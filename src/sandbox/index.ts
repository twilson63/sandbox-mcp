import { DaytonaSandboxProvider } from './daytonaProvider.js';
import type { SandboxProvider } from './types.js';

let provider: SandboxProvider | null = null;

export function getSandboxProvider(): SandboxProvider {
  if (provider) return provider;
  provider = new DaytonaSandboxProvider();
  return provider;
}
