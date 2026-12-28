import type { CcgConfig, CollaborationMode, SupportedLang } from '../types'

export interface CliOptions {
  lang?: SupportedLang
  force?: boolean
  skipPrompt?: boolean
  skipMcp?: boolean
  skills?: string
  allowWrapper?: boolean
  removeLegacyWrapperPermissions?: boolean
  frontend?: string
  backend?: string
  installDir?: string
}

export type { CcgConfig, CollaborationMode, SupportedLang }
