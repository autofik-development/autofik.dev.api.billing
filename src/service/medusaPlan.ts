import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { medusaConfig } from '../config/medusaConfig';
import { Plan } from '../entities/plan';
import { BillingCycle, PlanTier, UserRole } from '../enum';

type MedusaPlan = {
  id: string;
  key?: string;
  slug?: string;
  price?: number;
  currency_code?: string;
  billing_cycle?: 'monthly' | 'yearly';
  tier?: string;
  role?: string;
  yearly_tokens?: number;
  metadata?: Record<string, unknown> | null;
};

@Injectable()
export class MedusaPlanService {
  private readonly config = medusaConfig();

  async getPlan(planId: string, userRole?: UserRole): Promise<Plan> {
    const normalizedPlanId = planId?.trim();

    if (!normalizedPlanId) {
      throw new BadRequestException('planId is required');
    }

    const medusaPlan = (await this.getMedusaPlans()).find(
      (candidate) =>
        candidate.id === normalizedPlanId ||
        candidate.key === normalizedPlanId ||
        candidate.slug === normalizedPlanId,
    );

    if (!medusaPlan) {
      throw new NotFoundException(`Plan with id ${normalizedPlanId} not found`);
    }

    const plan = this.toPlan(medusaPlan);

    if (userRole && plan.userRole && plan.userRole !== userRole) {
      throw new ForbiddenException('Plan is not available for this user role');
    }

    return plan;
  }

  private async getMedusaPlans(): Promise<MedusaPlan[]> {
    const response = await this.fetchJson<{ plans?: MedusaPlan[] }>(
      '/store/plans',
    );
    return response.plans ?? [];
  }

  private async fetchJson<T>(path: string): Promise<T> {
    let response: Response;

    try {
      response = await fetch(`${this.config.baseUrl}${path}`, {
        headers: {
          'x-publishable-api-key': this.config.publishableKey,
        },
      });
    } catch {
      throw new ServiceUnavailableException(
        'Medusa plan service is unavailable',
      );
    }

    const bodyText = await response.text();
    const body = this.parseJsonBody(bodyText);
    const message = this.getResponseMessage(body);

    if (response.status === 400) {
      throw new BadRequestException(
        message ?? `Medusa plan service rejected request ${path}`,
      );
    }

    if (response.status === 404) {
      throw new NotFoundException(message ?? 'Plan not found');
    }

    if (!response.ok) {
      throw new ServiceUnavailableException(
        message ?? `Medusa plan service returned ${response.status}`,
      );
    }

    return body as T;
  }

  private parseJsonBody(bodyText: string): unknown {
    if (!bodyText) {
      return {};
    }

    try {
      return JSON.parse(bodyText);
    } catch {
      return { message: bodyText };
    }
  }

  private getResponseMessage(body: unknown): string | undefined {
    if (!body || typeof body !== 'object') {
      return undefined;
    }

    const message = (body as { message?: unknown; error?: unknown }).message;
    const error = (body as { message?: unknown; error?: unknown }).error;

    if (typeof message === 'string') {
      return message;
    }

    return typeof error === 'string' ? error : undefined;
  }

  private toPlan(plan: MedusaPlan): Plan {
    const metadata = plan.metadata ?? {};

    return {
      id: plan.id,
      tier: this.toTier(plan.tier ?? metadata.tier, plan.key),
      userRole: this.toUserRole(plan.role ?? metadata.user_role ?? metadata.userRole),
      price: Number(plan.price ?? 0),
      currency: plan.currency_code?.toUpperCase(),
      tokenCredit: this.toOptionalNumber(
        metadata.token_credit ?? metadata.tokenCredit ?? plan.yearly_tokens,
      ),
      billingCycle: this.toBillingCycle(
        metadata.billing_cycle ?? metadata.billingCycle,
        plan.billing_cycle,
      ),
    };
  }

  private toOptionalNumber(value: unknown): number | undefined {
    if (value === undefined || value === null || value === '') {
      return undefined;
    }

    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  }

  private toUserRole(value: unknown): UserRole | undefined {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();

    if (
      normalized === 'GARAGE' ||
      normalized === 'MECHANIC' ||
      normalized === 'CUSTOM'
    ) {
      return normalized;
    }

    return undefined;
  }

  private toTier(value: unknown, fallbackKey?: string): PlanTier {
    const normalized = String(value ?? fallbackKey ?? '')
      .trim()
      .toUpperCase();

    if (
      normalized === 'FREE' ||
      normalized === 'STARTER' ||
      normalized === 'STANDARD' ||
      normalized === 'PRO'
    ) {
      return normalized;
    }

    if (normalized === 'BUSINESS') {
      return 'PRO';
    }

    return 'STANDARD';
  }

  private toBillingCycle(
    metadataCycle: unknown,
    interval?: unknown,
  ): BillingCycle {
    const normalized = String(metadataCycle ?? '')
      .trim()
      .toUpperCase();

    if (normalized === 'MONTHLY' || normalized === 'YEARLY') {
      return normalized as BillingCycle;
    }

    const intervalStr = String(interval ?? '')
      .trim()
      .toLowerCase();
    if (intervalStr === 'month' || intervalStr === 'monthly') {
      return 'MONTHLY';
    }

    if (intervalStr === 'year' || intervalStr === 'yearly') {
      return 'YEARLY';
    }

    return 'YEARLY';
  }
}
