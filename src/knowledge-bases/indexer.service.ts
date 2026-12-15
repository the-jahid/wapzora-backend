import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { KnowledgeBase } from '../generated/prisma/client';
import { chunkText } from './chunk';
import { CHUNK_ID_SEPARATOR } from './knowledge-bases.types';

// Pinned so a server-side default moving on can't change these calls.
const PINECONE_API_VERSION = '2025-04';
// Pinecone caps a request at 2 MB; a 3072-dim vector is ~40 KB of JSON.
const UPSERT_BATCH = 32;
// Pinecone's documented limit of ids per delete.
const DELETE_BATCH = 1000;
const EMBED_BATCH = 64;
const DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-large';
const DEFAULT_DIMENSION = 3072;
// Pinecone answers every query with its nearest records whether or not they
// are about the question. Measured on the Go server: questions an index can
// answer score 0.17-0.46, ones it can't 0.03-0.07.
const MIN_RELEVANCE_SCORE = 0.15;
// Pinecone's most ids per list page.
const LIST_PAGE = 100;

// Every knowledge base created since 2026-11-11 writes into its owner's
// namespace, one per user. (One per knowledge base hit the old Pinecone
// plan's 100-namespace cap, and every create with text then failed.) A user
// can own several knowledge bases, so records in a user namespace carry their
// knowledge base's id as an id prefix and in metadata: one base's vectors can
// still be listed, deleted and searched on their own.
export function userNamespace(userId: string): string {
  return `user_${userId}`;
}

// The namespaces from before: one per knowledge base, 'kb_' + its id without
// dashes, holding bare-title ids. Those bases keep working as they are.
const OWN_NAMESPACE = /^kb_[0-9a-f]{32}$/;

// What the indexer needs to know about a knowledge base to find its vectors.
export type KnowledgeBaseRef = Pick<KnowledgeBase, 'id' | 'pineconeNamespace'>;

// One passage found for a question.
export type KnowledgeSnippet = { title: string; text: string; score: number };

type QueryMatch = {
  id: string;
  score?: number;
  metadata?: { title?: unknown; text?: unknown };
};

type StoredSource = {
  id: string;
  type: string;
  title: string;
  content: string;
};

type Vector = {
  id: string;
  values: number[];
  metadata: Record<string, string | number>;
};

// Turns stored sources into vectors in a knowledge base's Pinecone namespace:
// chunk with the knowledge base's own sizes, embed each chunk with OpenAI,
// upsert under the namespace. Ported from the Go server's
// internal/knowledgebases/indexer.go plus its pinecone and embeddings clients,
// writing into the same index, so ids and metadata have the same shape.
@Injectable()
export class IndexerService {
  private readonly logger = new Logger(IndexerService.name);
  private readonly openaiKey: string;
  private readonly model: string;
  private readonly pineconeKey: string;
  private readonly pineconeHost: string;
  private readonly dimension: number;

  constructor(config: ConfigService) {
    this.openaiKey = config.get<string>('OPENAI_API_KEY', '').trim();
    this.model = config.get<string>(
      'OPENAI_EMBEDDING_MODEL',
      DEFAULT_EMBEDDING_MODEL,
    );
    this.pineconeKey = config.get<string>('PINECONE_API_KEY', '').trim();
    const host = config.get<string>('PINECONE_INDEX_HOST', '').trim();
    this.pineconeHost = !host
      ? ''
      : (/^https?:\/\//.test(host) ? host : `https://${host}`).replace(
          /\/+$/,
          '',
        );
    this.dimension =
      Number(config.get('PINECONE_INDEX_DIMENSION')) || DEFAULT_DIMENSION;
  }

  // False when a key or the index host is missing. Every other knowledge base
  // endpoint keeps working; only indexing answers 503.
  get enabled(): boolean {
    return Boolean(this.openaiKey && this.pineconeKey && this.pineconeHost);
  }

  // Indexes freshly stored sources, then hands record() each one's chunk
  // count, in order, to save on the rows. All-or-nothing: if anything fails,
  // record() included, the vectors this call wrote are deleted again before
  // the error is rethrown. The rows are the caller's to clean up.
  async indexSources(
    kb: KnowledgeBase,
    sources: StoredSource[],
    record: (chunkCounts: number[]) => Promise<void>,
  ) {
    const namespace = this.namespaceOf(kb);
    const written: string[] = [];
    const counts: number[] = [];
    try {
      for (const source of sources) {
        const chunks = chunkText(
          source.content,
          kb.minChunkSize,
          kb.maxChunkSize,
        );
        counts.push(chunks.length);
        if (!chunks.length) continue;

        const embeddings = await this.embed(chunks);
        const ids = chunks.map((_, i) => vectorId(kb, source.title, i));
        // Added before the upsert: it runs in batches, so a failure can leave
        // part of this source written.
        written.push(...ids);
        await this.upsert(
          namespace,
          chunks.map((text, i) => ({
            id: ids[i],
            values: embeddings[i],
            // The chunk text rides along so a retrieval hit can go straight
            // into a prompt without reading Postgres again.
            metadata: {
              knowledge_base_id: kb.id,
              source_id: source.id,
              type: source.type,
              title: source.title,
              chunk_index: i,
              text,
            },
          })),
        );
      }
      await record(counts);
    } catch (err) {
      if (written.length) {
        await this.deleteIds(namespace, written).catch((cleanup: Error) =>
          this.logger.error(
            `rolling back ${written.length} vectors in ${namespace} failed: ${cleanup.message}`,
          ),
        );
      }
      throw err;
    }
  }

  // How many chunks (so vectors) a text makes in this knowledge base.
  chunkCount(kb: KnowledgeBase, content: string): number {
    return chunkText(content, kb.minChunkSize, kb.maxChunkSize).length;
  }

  // Re-indexes one source whose text was edited, under the same ids, and
  // returns its new chunk count. Everything is embedded before anything is
  // written, so a failed embedding leaves the old vectors as they were. Then
  // the chunks are upserted over the old ids and any ids the source used
  // beyond its new count (staleCount says how many it may have) are deleted,
  // so no chunk of the old text stays searchable.
  async replaceSourceVectors(
    kb: KnowledgeBase,
    source: StoredSource,
    staleCount: number,
  ): Promise<number> {
    const namespace = this.namespaceOf(kb);
    const chunks = chunkText(source.content, kb.minChunkSize, kb.maxChunkSize);
    const embeddings = chunks.length ? await this.embed(chunks) : [];
    const ids = chunks.map((_, i) => vectorId(kb, source.title, i));
    await this.upsert(
      namespace,
      chunks.map((text, i) => ({
        id: ids[i],
        values: embeddings[i],
        metadata: {
          knowledge_base_id: kb.id,
          source_id: source.id,
          type: source.type,
          title: source.title,
          chunk_index: i,
          text,
        },
      })),
    );
    if (staleCount > chunks.length) {
      const leftovers = Array.from(
        { length: staleCount - chunks.length },
        (_, i) => vectorId(kb, source.title, chunks.length + i),
      );
      await this.deleteIds(namespace, leftovers);
    }
    return chunks.length;
  }

  // Removes one source's vectors, rebuilding the ids from its title and
  // stored chunk count. Nothing to do for a source that was never indexed.
  async deleteSourceVectors(
    kb: KnowledgeBase,
    source: { title: string; chunkCount: number },
  ) {
    if (source.chunkCount <= 0) return;
    const ids = Array.from({ length: source.chunkCount }, (_, i) =>
      vectorId(kb, source.title, i),
    );
    await this.deleteIds(this.namespaceOf(kb), ids);
  }

  // Removes every vector of a knowledge base: its whole namespace for an
  // older one, every id under its prefix in a user namespace (the owner's
  // other knowledge bases live there too). Pinecone answers 404 for a
  // namespace that holds nothing, which is the state wanted.
  async purgeNamespace(kb: KnowledgeBaseRef) {
    if (!kb.pineconeNamespace) return;
    try {
      if (holdsSeveral(kb)) {
        const ids = await this.listIds(kb.pineconeNamespace, idPrefix(kb));
        if (ids.length) await this.deleteIds(kb.pineconeNamespace, ids);
        return;
      }
      await this.pinecone('/vectors/delete', {
        namespace: kb.pineconeNamespace,
        deleteAll: true,
      });
    } catch (err) {
      if (!(err instanceof UpstreamError && err.status === 404)) throw err;
    }
  }

  // The best passages for a question across knowledge bases, most relevant
  // first. One query per namespace: an older base's own namespace as is, a
  // user namespace filtered to just the bases asked about, since the owner's
  // other knowledge bases live there too. One query failing leaves the
  // others' answers; only every one failing throws. This shares embed() with
  // indexing because a question embedded by another model wouldn't be
  // comparable to the chunks.
  async search(
    knowledgeBases: KnowledgeBaseRef[],
    query: string,
    topK: number,
  ): Promise<KnowledgeSnippet[]> {
    const question = query.trim();
    // namespace -> the knowledge base ids to filter to, or null for no filter.
    const byNamespace = new Map<string, string[] | null>();
    for (const kb of knowledgeBases) {
      if (!kb.pineconeNamespace) continue;
      if (!holdsSeveral(kb)) {
        byNamespace.set(kb.pineconeNamespace, null);
        continue;
      }
      const ids = byNamespace.get(kb.pineconeNamespace) ?? [];
      byNamespace.set(kb.pineconeNamespace, [...ids, kb.id]);
    }
    if (!question || !byNamespace.size) return [];
    const [vector] = await this.embed([question]);

    const results = await Promise.allSettled(
      [...byNamespace].map(([namespace, ids]) =>
        this.query(
          namespace,
          vector,
          topK,
          ids ? { knowledge_base_id: { $in: ids } } : undefined,
        ),
      ),
    );
    const failed = results.find((r) => r.status === 'rejected');
    if (failed && results.every((r) => r.status === 'rejected')) {
      throw failed.reason;
    }
    return results
      .flatMap((r) => (r.status === 'fulfilled' ? r.value : []))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  private namespaceOf(kb: KnowledgeBaseRef): string {
    if (!kb.pineconeNamespace) {
      throw new Error(`knowledge base ${kb.id} has no vector-store namespace`);
    }
    return kb.pineconeNamespace;
  }

  // One vector per input, in input order.
  private async embed(inputs: string[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let start = 0; start < inputs.length; start += EMBED_BATCH) {
      const batch = inputs.slice(start, start + EMBED_BATCH);
      const res = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.openaiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          input: batch,
          dimensions: this.dimension,
        }),
        signal: AbortSignal.timeout(60_000),
      });
      const body = (await res.json().catch(() => null)) as {
        data?: { index: number; embedding: number[] }[];
        error?: { message?: string };
      } | null;
      if (!res.ok) {
        throw new UpstreamError(
          'openai embeddings',
          res.status,
          body?.error?.message ?? res.statusText,
        );
      }
      const data = [...(body?.data ?? [])].sort((a, b) => a.index - b.index);
      if (data.length !== batch.length) {
        throw new Error(
          `openai embeddings: got ${data.length} vectors for ${batch.length} inputs`,
        );
      }
      out.push(...data.map((d) => d.embedding));
    }
    return out;
  }

  private async upsert(namespace: string, vectors: Vector[]) {
    for (const v of vectors) {
      if (v.values.length !== this.dimension) {
        throw new Error(
          `pinecone: vector ${v.id} has ${v.values.length} dimensions, index expects ${this.dimension}`,
        );
      }
    }
    for (let start = 0; start < vectors.length; start += UPSERT_BATCH) {
      await this.pinecone('/vectors/upsert', {
        namespace,
        vectors: vectors.slice(start, start + UPSERT_BATCH),
      });
    }
  }

  // Ids that aren't there are ignored, so this is safe as a rollback.
  private async deleteIds(namespace: string, ids: string[]) {
    for (let start = 0; start < ids.length; start += DELETE_BATCH) {
      await this.pinecone('/vectors/delete', {
        namespace,
        ids: ids.slice(start, start + DELETE_BATCH),
      });
    }
  }

  // Every id in a namespace that starts with prefix. Listing is
  // eventually consistent, so a record written seconds ago can be missing.
  private async listIds(namespace: string, prefix: string) {
    const ids: string[] = [];
    let token = '';
    do {
      const params = new URLSearchParams({
        namespace,
        prefix,
        limit: String(LIST_PAGE),
      });
      if (token) params.set('paginationToken', token);
      const res = await this.pinecone(`/vectors/list?${params}`);
      const body = (await res.json()) as {
        vectors?: { id: string }[];
        pagination?: { next?: string };
      };
      ids.push(...(body.vectors ?? []).map((v) => v.id));
      token = body.pagination?.next ?? '';
    } while (token);
    return ids;
  }

  // Asks for the full topK from each namespace, because the merge in search()
  // decides which are worth keeping. A namespace that holds nothing is a 404.
  private async query(
    namespace: string,
    vector: number[],
    topK: number,
    filter?: Record<string, unknown>,
  ) {
    try {
      const res = await this.pinecone('/query', {
        namespace,
        vector,
        topK,
        includeMetadata: true,
        ...(filter ? { filter } : {}),
      });
      const body = (await res.json()) as { matches?: QueryMatch[] };
      return (body.matches ?? []).flatMap(toSnippet);
    } catch (err) {
      if (err instanceof UpstreamError && err.status === 404) return [];
      throw err;
    }
  }

  // POSTs payload as JSON, or GETs path when there is none.
  private async pinecone(path: string, payload?: unknown) {
    const res = await fetch(this.pineconeHost + path, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: {
        'Api-Key': this.pineconeKey,
        'X-Pinecone-API-Version': PINECONE_API_VERSION,
        ...(payload === undefined
          ? {}
          : { 'Content-Type': 'application/json' }),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new UpstreamError(
        'pinecone',
        res.status,
        (await res.text().catch(() => '')).trim(),
      );
    }
    return res;
  }
}

// Reads back what indexSources wrote with a chunk. A match too weak to use, or
// with no text, is dropped so it doesn't take a slot in the ranked list.
function toSnippet(match: QueryMatch): KnowledgeSnippet[] {
  const score = match.score ?? 0;
  const { title, text } = match.metadata ?? {};
  const passage = typeof text === 'string' ? text.trim() : '';
  if (score < MIN_RELEVANCE_SCORE || !passage) return [];
  const name = typeof title === 'string' ? title.trim() : '';
  return [
    {
      title:
        name ||
        match.id.replace(/^[0-9a-f-]{36}\//, '').split(CHUNK_ID_SEPARATOR)[0],
      text: passage,
      score,
    },
  ];
}

class UpstreamError extends Error {
  constructor(
    service: string,
    readonly status: number,
    detail: string,
  ) {
    super(`${service}: request failed (${status}): ${detail}`);
  }
}

// True for a namespace several knowledge bases share (a user namespace),
// false for an older base's namespace of its own.
function holdsSeveral(kb: KnowledgeBaseRef): boolean {
  return !OWN_NAMESPACE.test(kb.pineconeNamespace ?? '');
}

// "<knowledge base id>/" in a user namespace, where titles from the owner's
// different knowledge bases would otherwise collide; nothing in an older
// base's own namespace. A uuid has a fixed length, so no base's prefix starts
// another's.
function idPrefix(kb: KnowledgeBaseRef): string {
  return holdsSeveral(kb) ? `${kb.id}/` : '';
}

// A chunk's Pinecone record id: the source title verbatim after the prefix,
// so the console lists content by name; chunks after the first get "#2",
// "#3", ... Unique because titles are unique per knowledge base and may not
// contain "#".
function vectorId(
  kb: KnowledgeBaseRef,
  title: string,
  chunkIndex: number,
): string {
  const id = idPrefix(kb) + title;
  return chunkIndex === 0 ? id : `${id}${CHUNK_ID_SEPARATOR}${chunkIndex + 1}`;
}
