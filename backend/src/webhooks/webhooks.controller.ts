import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { CreateWebhookDto } from './dto/create-webhook.dto.js';
import { WebhooksService } from './webhooks.service.js';

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooksService: WebhooksService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async receiveWebhook(@Body() dto: CreateWebhookDto) {
    return this.webhooksService.ingestWebhook(dto);
  }

  @Get()
  async getAllEvents(@Query('limit') limit?: string) {
    const parsedLimit = limit ? Math.min(Number(limit), 500) : 100;
    return this.webhooksService.listEvents(parsedLimit);
  }

  @Post(':eventId/retry')
  @HttpCode(HttpStatus.OK)
  async retryFailedEvent(@Param('eventId') eventId: string) {
    return this.webhooksService.manualRetry(eventId);
  }

  @Post(':eventId/simulate-crash')
  @HttpCode(HttpStatus.OK)
  async simulateWorkerCrash(@Param('eventId') eventId: string) {
    return this.webhooksService.expireLeaseForCrashDemo(eventId);
  }
}