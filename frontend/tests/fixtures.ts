import type { ProviderConfig } from '@/api/settings'

export const localProvider: ProviderConfig = {
  provider: 'local',
  mode: 'local_only',
  model: null,
  base_url: null,
  groq_model: null,
  groq_base_url: null,
  litert_model: null,
  litert_base_url: null,
  egress_categories: [],
}
