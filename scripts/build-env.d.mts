import type { Plugin } from 'vite'

export declare const requiredBuildSettings: readonly string[]
export declare function buildSettingProblems(env: Record<string, string | undefined>): string[]
export declare function demoBuildProblems(env: Record<string, string | undefined>): string[]
export declare function sesameBuildSettings(): Plugin
