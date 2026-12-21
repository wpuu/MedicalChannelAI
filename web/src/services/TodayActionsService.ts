import type { PoolPageRequest } from '@/utils/poolFilters'
import type {
  FollowupInput,
  OutreachDraft,
  TodayActionCard,
  TodayActionsResponse,
} from '@/types'

export interface TodayActionsLoadOptions {
  hydrateFollowups?: boolean
  /** Server-side pool page request (audit P0-2); only the pool page uses it. */
  pool?: PoolPageRequest
}

export interface TodayActionsService {
  getTodayActions(options?: TodayActionsLoadOptions): Promise<TodayActionsResponse>
  getOpportunity(id: string): Promise<TodayActionCard | null>
  updateFollowup(id: string, input: FollowupInput): Promise<void>
  requestOutreachDraft(id: string): Promise<OutreachDraft>
}
