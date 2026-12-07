import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { CreateWebhookDto } from './dto/create-webhook.dto.js';

@Injectable()
export class WebhooksService {
  constructor(private readonly prisma: PrismaService) {}

  async ingestWebhook(dto: CreateWebhookDto) {
    const maxAttempts = Number(process.env.MAX_ATTEMPTS || 3);

    // Atomic duplicate protection: keeps the first payload if eventId already exists
    await this.prisma.$executeRaw`
      INSERT INTO webhook_events (
        event_id,
        type,
        payload,
        status,
        attempt_count,
        max_attempts,
        next_run_at,
        created_at,
        updated_at
      )
      VALUES (
        ${dto.eventId},
        ${dto.type},
        ${JSON.stringify(dto.data)}::jsonb,
        'PENDING'::"EventStatus",
        0,
        ${maxAttempts},
        NOW(),
        NOW(),
        NOW()
      )
      ON CONFLICT (event_id) DO NOTHING
    `;

    return {
      accepted: true,
      eventId: dto.eventId,
    };
  }

  async listEvents(limit = 100) {
    const [events, processedOrdersCount, activeWorkers] = await Promise.all([
      this.prisma.webhookEvent.findMany({
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          attempts: {
            orderBy: { attemptNumber: 'asc' },
          },
          processedOrder: true,
        },
      }),
      this.prisma.processedOrder.count(),
      this.prisma.webhookEvent.findMany({
        where: {
          status: 'PROCESSING',
          lockedBy: { not: null },
        },
        select: {
          eventId: true,
          lockedBy: true,
          lockedUntil: true,
          attemptCount: true,
        },
      }),
    ]);

    return {
      events,
      summary: {
        totalEvents: events.length,
        processedOrdersCount,
        activeWorkers,
      },
    };
  }

  async manualRetry(eventId: string) {
    const event = await this.prisma.webhookEvent.findUnique({
      where: { eventId },
    });

    if (!event) {
      throw new NotFoundException(`Event ${eventId} not found`);
    }

    if (event.status !== 'FAILED') {
      throw new BadRequestException(
        `Only permanently FAILED events can be manually retried (current status: ${event.status})`,
      );
    }

    const extraBudget = Number(process.env.MAX_ATTEMPTS || 3);

    // Gives a fresh retry budget while keeping attemptCount strictly increasing
    return this.prisma.webhookEvent.update({
      where: { eventId },
      data: {
        status: 'PENDING',
        maxAttempts: event.attemptCount + extraBudget,
        nextRunAt: new Date(),
        lockedUntil: null,
        lockedBy: null,
      },
    });
  }

  async expireLeaseForCrashDemo(eventId: string) {
    const event = await this.prisma.webhookEvent.findUnique({
      where: { eventId },
    });

    if (!event) {
      throw new NotFoundException(`Event ${eventId} not found`);
    }

    if (event.status !== 'PROCESSING') {
      throw new BadRequestException(
        `Event ${eventId} is not currently PROCESSING`,
      );
    }

    // Simulates a worker dying mid-flight by immediately expiring its lease
    return this.prisma.webhookEvent.update({
      where: { eventId },
      data: {
        lockedUntil: new Date(Date.now() - 1000),
      },
    });
  }
}