import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WhatsAppModule } from '../whatsapp/whatsapp.module';
import { FollowUpsController } from './follow-ups.controller';
import { FollowUpsService } from './follow-ups.service';
import { PhoneChatImporter } from './phone-chats';

@Module({
  imports: [AuthModule, WhatsAppModule],
  controllers: [FollowUpsController],
  providers: [FollowUpsService, PhoneChatImporter],
})
export class FollowUpsModule {}
