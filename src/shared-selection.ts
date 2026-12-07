import { randomInt, randomUUID } from "node:crypto";
import {
  type AccountStore,
  type AccountsData,
  credentialGeneration,
  defineOwn,
  defineOwnMap,
  getOwnCredential,
  type ProviderAccountsData,
  parseAccountName,
  type StoredCredential,
} from "./account-store.js";

export const OPENAI_POOL_PROVIDERS = ["openai", "openai-codex"] as const;
export type OpenAIPoolProviderId = (typeof OPENAI_POOL_PROVIDERS)[number];

export function isOpenAIPoolProvider(value: string | undefined): value is OpenAIPoolProviderId {
  return value === "openai" || value === "openai-codex";
}

export type OpenAIPoolCandidate = {
  provider: OpenAIPoolProviderId;
  account: string;
};

export type SharedSelection =
  | { provider: OpenAIPoolProviderId; account: string; revision: string }
  | { provider?: undefined; account: null; revision: string };

export function poolCandidateKey(candidate: OpenAIPoolCandidate): string {
  return `${candidate.provider}:${candidate.account}`;
}

export function samePoolCandidate(
  left: { provider?: OpenAIPoolProviderId; account: string | null } | undefined,
  right: { provider?: OpenAIPoolProviderId; account: string | null } | undefined,
): boolean {
  if (!left || !right) return false;
  if (left.account === null || right.account === null) return left.account === null && right.account === null;
  return left.provider === right.provider && left.account === right.account;
}

export function getPoolCredential(data: AccountsData, target: OpenAIPoolCandidate): StoredCredential | undefined {
  return getOwnCredential(data.providers[target.provider]?.accounts ?? {}, target.account);
}

export function listOpenAIPoolAccounts(
  data: AccountsData,
): Array<{ provider: OpenAIPoolProviderId; account: string; credential: StoredCredential }> {
  const entries: Array<{ provider: OpenAIPoolProviderId; account: string; credential: StoredCredential }> = [];
  for (const provider of OPENAI_POOL_PROVIDERS) {
    const accounts = data.providers[provider]?.accounts;
    if (!accounts) continue;
    for (const [account, credential] of Object.entries(accounts)) {
      entries.push({ provider, account, credential });
    }
  }
  return entries;
}

export function orderOpenAIPoolCandidates(
  data: AccountsData,
  current: { provider?: OpenAIPoolProviderId; account: string | null } | undefined,
): OpenAIPoolCandidate[] {
  const candidates = listOpenAIPoolAccounts(data)
    .filter(({ credential }) => credential.type === "oauth")
    .map(({ provider, account }) => ({ provider, account }));
  if (!current || current.account === null) return candidates;
  const index = candidates.findIndex((candidate) => samePoolCandidate(candidate, current));
  if (index === -1) return candidates;
  return [...candidates.slice(index + 1), ...candidates.slice(0, index)];
}

export function readSharedSelection(data: AccountsData): SharedSelection | undefined {
  // An older running Pi can write a legacy selection after migration. Treat that
  // as a newer explicit choice and migrate it again instead of silently reverting it.
  const legacy = data.providers.openai?.sharedSelection;
  if (legacy !== undefined) return parseSharedSelectionValue(legacy, true);
  if (data.sharedSelection === undefined) return undefined;
  return parseSharedSelectionValue(data.sharedSelection, false);
}

function parseSharedSelectionValue(value: unknown, allowImplicitOpenAIProvider: boolean): SharedSelection {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid shared OpenAI selection.");
  }
  const { account, provider, revision } = value as {
    account?: unknown;
    provider?: unknown;
    revision?: unknown;
  };
  if (typeof revision !== "string" || !revision) {
    throw new Error("Invalid shared OpenAI selection.");
  }
  if (account === null) {
    if (provider !== undefined) throw new Error("Invalid shared OpenAI selection.");
    return { account: null, revision };
  }
  if (typeof account !== "string" || !parseAccountName(account).ok || account.trim() !== account) {
    throw new Error("Invalid shared OpenAI selection.");
  }
  const resolvedProvider = provider === undefined && allowImplicitOpenAIProvider ? "openai" : provider;
  if (typeof resolvedProvider !== "string" || !isOpenAIPoolProvider(resolvedProvider)) {
    throw new Error("Invalid shared OpenAI selection.");
  }
  return { provider: resolvedProvider, account, revision };
}

export function chooseOpenAIAccount(
  data: AccountsData,
  attempted: ReadonlySet<string> = new Set(),
  draw: (max: number) => number = randomInt,
): OpenAIPoolCandidate | undefined {
  const candidates = listOpenAIPoolAccounts(data)
    .filter(
      ({ provider, account, credential }) =>
        credential.type === "oauth" && !attempted.has(poolCandidateKey({ provider, account })),
    )
    .map(({ provider, account }) => ({ provider, account }));
  return candidates.length ? candidates[draw(candidates.length)] : undefined;
}

export function shouldPreconfigureOpenAIPool(data: AccountsData): boolean {
  const existing = readSharedSelection(data);
  if (existing) return existing.account !== null;
  for (const provider of OPENAI_POOL_PROVIDERS) {
    const state = data.providers[provider];
    if (state?.active && getOwnCredential(state.accounts, state.active)) return true;
  }
  return chooseOpenAIAccount(data) !== undefined;
}

export function syncPoolProviders(
  data: AccountsData,
  selection: SharedSelection,
  stampGenerations = false,
): AccountsData {
  let providers = defineOwnMap(data.providers);
  for (const providerId of OPENAI_POOL_PROVIDERS) {
    const current = providers[providerId];
    if (!current && !(selection.account !== null && selection.provider === providerId)) continue;
    let accounts = defineOwnMap(current?.accounts ?? {});
    if (stampGenerations) {
      for (const [name, credential] of Object.entries(accounts)) {
        if (!credentialGeneration(credential)) {
          accounts = defineOwn(accounts, name, {
            ...credential,
            piAccountsGeneration: randomUUID(),
          });
        }
      }
    }
    const nextState: ProviderAccountsData = { ...(current ?? {}), accounts };
    delete nextState.sharedSelection;
    if (selection.account !== null && selection.provider === providerId) {
      nextState.active = selection.account;
    } else {
      delete nextState.active;
    }
    providers = defineOwn(providers, providerId, nextState);
  }
  return { ...data, providers, sharedSelection: selection };
}

/** The account store is the sole authority. No session snapshot may publish over it. */
export class OpenAISelection {
  constructor(private readonly store: AccountStore) {}

  async ensure(signal?: AbortSignal): Promise<SharedSelection> {
    let data = await this.store.readAsync(signal);
    const hasTopLevel = Object.hasOwn(data, "sharedSelection") && data.sharedSelection !== undefined;
    const hasLegacy = Object.hasOwn(data.providers.openai ?? {}, "sharedSelection");
    const existing = readSharedSelection(data);
    if (
      existing &&
      hasTopLevel &&
      !hasLegacy &&
      listOpenAIPoolAccounts(data).every(({ credential }) => credentialGeneration(credential))
    ) {
      return existing;
    }
    data = await this.store.updateAsync(async (latest) => {
      const current = readSharedSelection(latest);
      if (current) {
        return syncPoolProviders(latest, current, true);
      }
      let initial: OpenAIPoolCandidate | undefined;
      for (const provider of OPENAI_POOL_PROVIDERS) {
        const state = latest.providers[provider];
        if (state?.active && getOwnCredential(state.accounts, state.active)) {
          initial = { provider, account: state.active };
          break;
        }
      }
      initial ??= chooseOpenAIAccount(latest);
      const created: SharedSelection = initial
        ? { provider: initial.provider, account: initial.account, revision: randomUUID() }
        : { account: null, revision: randomUUID() };
      return syncPoolProviders(latest, created, true);
    }, signal);
    const selection = readSharedSelection(data);
    if (!selection) throw new Error("Could not establish the shared OpenAI selection.");
    return selection;
  }

  async select(
    target: OpenAIPoolCandidate | null,
    signal?: AbortSignal,
    isCurrent: () => boolean = () => true,
    expectedRevision?: string,
    expectedGeneration?: string,
  ): Promise<SharedSelection | undefined> {
    let published: SharedSelection | undefined;
    await this.store.updateAsync(async (data) => {
      signal?.throwIfAborted();
      if (
        !isCurrent() ||
        (expectedRevision !== undefined && readSharedSelection(data)?.revision !== expectedRevision)
      ) {
        return data;
      }
      if (target !== null) {
        const credential = getPoolCredential(data, target);
        if (!credential) throw new Error("OpenAI account no longer exists.");
        if (expectedGeneration !== undefined && credentialGeneration(credential) !== expectedGeneration) {
          return data;
        }
      }
      published = target
        ? { provider: target.provider, account: target.account, revision: randomUUID() }
        : { account: null, revision: randomUUID() };
      return syncPoolProviders(data, published, true);
    }, signal);
    return published;
  }

  async removeAccount(
    providerId: OpenAIPoolProviderId,
    accountName: string,
    signal?: AbortSignal,
    isCurrent: () => boolean = () => true,
  ): Promise<{ removed: boolean; removedSelection: boolean; nextSelection?: SharedSelection }> {
    let removed = false;
    let removedSelection = false;
    let nextSelection: SharedSelection | undefined;
    await this.store.updateAsync(async (data) => {
      signal?.throwIfAborted();
      const state = data.providers[providerId];
      if (!isCurrent() || !state || !getOwnCredential(state.accounts, accountName)) return data;
      removed = true;
      const shared = readSharedSelection(data);
      removedSelection =
        shared !== undefined &&
        shared.account !== null &&
        shared.provider === providerId &&
        shared.account === accountName;
      const replacement = removedSelection ? orderOpenAIPoolCandidates(data, shared)[0] : undefined;
      const accounts = defineOwnMap(state.accounts);
      delete accounts[accountName];
      const nextProviderState: ProviderAccountsData = {
        ...state,
        active: state.active === accountName ? undefined : state.active,
        accounts,
      };
      delete nextProviderState.sharedSelection;
      let providers = defineOwn(data.providers, providerId, nextProviderState);
      if (providers.openai && Object.hasOwn(providers.openai, "sharedSelection")) {
        const cleanedOpenAI = { ...providers.openai };
        delete cleanedOpenAI.sharedSelection;
        providers = defineOwn(providers, "openai", cleanedOpenAI);
      }
      const baseData: AccountsData = { ...data, providers };
      if (removedSelection) {
        nextSelection = replacement
          ? { provider: replacement.provider, account: replacement.account, revision: randomUUID() }
          : { account: null, revision: randomUUID() };
        return syncPoolProviders(baseData, nextSelection, true);
      }
      if (shared) {
        return syncPoolProviders(baseData, shared, false);
      }
      return baseData;
    }, signal);
    return { removed, removedSelection, nextSelection };
  }
}
