import { stripVTControlCharacters } from "node:util";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type AccountStore, defineOwnMap, getOwnCredential, type StoredCredential } from "./account-store.js";
import { type AccountProviderAdapter, type AccountProviderId, SUPPORTED_PROVIDER_IDS } from "./oauth.js";
import type { ProviderAccountSelections } from "./session-selection.js";
import {
  getPoolCredential,
  isOpenAIPoolProvider,
  OPENAI_POOL_PROVIDERS,
  type OpenAIPoolCandidate,
  type OpenAIPoolProviderId,
  readSharedSelection,
  type SharedSelection,
} from "./shared-selection.js";

const LOGIN_ACTION = "Login new account";
const API_KEY_ACTION = "Add API key account";
const DEFAULT_ACTION = "Set default account";
const REMOVE_ACTION = "Remove account";
const SWITCH_PROVIDER_ACTION = "Switch provider account";
const SWITCH_ANOTHER_PROVIDER_ACTION = "Switch another provider’s account";
const OPENAI_POOL_DISPLAY_NAME = "OpenAI";

type AccountMenuSession = {
  selections: ProviderAccountSelections;
  error?: string;
  environmentAccount?: string;
  environmentError?: string;
};

type AccountMenuOwner = {
  signal: AbortSignal;
  isCurrent(): boolean;
};

type AccountMenuHandlers = {
  login(
    adapter: AccountProviderAdapter,
    name: string,
    signal: AbortSignal,
    isCurrent: () => boolean,
    method?: "oauth" | "api_key",
  ): Promise<void>;
  switch(adapter: AccountProviderAdapter, name: string, signal: AbortSignal, isCurrent: () => boolean): Promise<void>;
  remove(adapter: AccountProviderAdapter, name: string, signal: AbortSignal, isCurrent: () => boolean): Promise<void>;
};

type ProviderMenuState = {
  id: AccountProviderId;
  adapter: AccountProviderAdapter;
  active: string | undefined;
  defaultAccount: string | undefined;
  selectionInvalid: boolean;
  accounts: Record<string, StoredCredential>;
};

type OpenAIPoolEntry = {
  provider: OpenAIPoolProviderId;
  adapter: AccountProviderAdapter;
  account: string;
  label: string;
};

type OpenAIPoolMenuState = {
  displayName: string;
  adapters: AccountProviderAdapter[];
  active: OpenAIPoolCandidate | undefined;
  selectionInvalid: boolean;
  entries: OpenAIPoolEntry[];
};

type MenuSnapshot = {
  states: Map<AccountProviderId, ProviderMenuState>;
  pool: OpenAIPoolMenuState | undefined;
};

export async function showAccountsMenu(
  ctx: ExtensionCommandContext,
  store: AccountStore,
  adapters: Map<AccountProviderId, AccountProviderAdapter>,
  session: AccountMenuSession,
  handlers: AccountMenuHandlers,
  owner: AccountMenuOwner,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("/accounts requires interactive UI (TUI or RPC mode).", "error");
    return;
  }
  const isCurrent = () => owner.isCurrent() && !owner.signal.aborted;
  const fromEnvironment = session.environmentAccount !== undefined || session.environmentError !== undefined;
  const readSnapshot = () => readMenuSnapshot(store, adapters, session);

  async function select(title: string, options: string[]): Promise<string | undefined> {
    if (!isCurrent()) return undefined;
    const choice = await ctx.ui.select(title, options, { signal: owner.signal });
    return isCurrent() && choice !== undefined && options.includes(choice) ? choice : undefined;
  }

  async function selectProvider(title: string, providers: ProviderMenuState[]): Promise<ProviderMenuState | undefined> {
    const choice = await select(
      title,
      providers.map((provider) => provider.adapter.displayName),
    );
    return providers.find((provider) => provider.adapter.displayName === choice);
  }

  async function switchAccount(providerId: AccountProviderId): Promise<boolean> {
    if (isOpenAIPoolProvider(providerId)) return switchOpenAIPoolAccount();
    while (isCurrent()) {
      const provider = (await readSnapshot()).states.get(providerId);
      if (!provider || !isCurrent()) return true;
      const name = await select(
        `Switch ${provider.adapter.displayName} account\nCurrent account: ${provider.active ?? "default"}`,
        switchAccountOptions(provider.active, accountNames(provider), provider.selectionInvalid),
      );
      if (!isCurrent()) return true;
      if (name === undefined) return false;
      if (fromEnvironment) {
        ctx.ui.notify(
          "PI_ACCOUNT controls this process's account selection. Unset it and restart Pi to switch accounts.",
          "warning",
        );
        return false;
      }
      await handlers.switch(provider.adapter, name, owner.signal, isCurrent);
      return true;
    }
    return true;
  }

  async function switchOpenAIPoolAccount(): Promise<boolean> {
    while (isCurrent()) {
      const { pool } = await readSnapshot();
      if (!pool || !isCurrent()) return true;
      const currentLabel = pool.active ? formatPoolAccount(pool.active.provider, pool.active.account) : "default";
      const options = switchOpenAIPoolOptions(pool);
      const choice = await select(
        `Switch ${pool.displayName} account\nCurrent account: ${currentLabel}`,
        options.map((option) => option.label),
      );
      if (!isCurrent()) return true;
      const selected = options.find((option) => option.label === choice);
      if (!selected) return false;
      if (fromEnvironment) {
        ctx.ui.notify(
          "PI_ACCOUNT controls this process's account selection. Unset it and restart Pi to switch accounts.",
          "warning",
        );
        return false;
      }
      await handlers.switch(selected.adapter, selected.accountName, owner.signal, isCurrent);
      return true;
    }
    return true;
  }

  async function setDefault(): Promise<boolean> {
    while (isCurrent()) {
      const providers = sortedProviderStates((await readSnapshot()).states).filter(
        (provider) => !isOpenAIPoolProvider(provider.id),
      );
      const provider = await selectProvider(
        "Default accounts for new sessions\nUser-wide settings. Existing sessions keep their own accounts.",
        providers,
      );
      if (!provider) return false;
      while (isCurrent()) {
        const latest = (await readSnapshot()).states.get(provider.id);
        if (!latest || !isCurrent()) return true;
        const options = [
          ...(latest.defaultAccount === undefined ? [] : ["Pi built-in login"]),
          ...accountNames(latest).filter((name) => name !== latest.defaultAccount),
        ];
        const choice = await select(
          `Default ${provider.adapter.displayName} account\nSaved default: ${latest.defaultAccount ?? "Pi built-in login"}\nApplies to new sessions only. Selecting an account saves immediately.`,
          options,
        );
        if (!isCurrent()) return true;
        if (choice === undefined) break;
        const name = choice === "Pi built-in login" ? undefined : choice;
        try {
          const saved = await store.updateProvider(provider.id, (state) => {
            if (!isCurrent()) throw new DOMException("Menu closed", "AbortError");
            if (name !== undefined && !getOwnCredential(state.accounts, name))
              throw new Error("Account no longer exists");
            return { ...state, active: name };
          });
          if (isCurrent()) {
            ctx.ui.notify(
              `Default ${provider.adapter.displayName} account for new sessions: ${saved.active ?? "Pi built-in login"}. This session is unchanged.`,
              "info",
            );
          }
          return true;
        } catch {
          if (!isCurrent()) return true;
          ctx.ui.notify("Could not save the default account. Check account storage and try again.", "error");
        }
      }
    }
    return true;
  }

  async function removeAccount(): Promise<boolean> {
    while (isCurrent()) {
      const options = removeAccountOptions((await readSnapshot()).states, toProviderId(ctx.model?.provider));
      const choice = await select(
        "Remove account",
        options.map((option) => option.label),
      );
      if (!isCurrent()) return true;
      const option = options.find((option) => option.label === choice);
      if (!option) return false;
      const latest = await store.readProviderAsync(option.adapter.id);
      if (!isCurrent()) return true;
      const credential = getOwnCredential(latest.accounts, option.accountName);
      if (!credential) continue;
      const confirmed = await ctx.ui.confirm(
        "Remove account",
        credential.piAccountsDrive === undefined
          ? `Remove ${option.adapter.displayName} account "${option.accountName}"?`
          : `Remove ${option.adapter.displayName} account "${option.accountName}" from this PC? The Google Drive copy will remain.`,
        { signal: owner.signal },
      );
      if (confirmed && isCurrent()) {
        await handlers.remove(option.adapter, option.accountName, owner.signal, isCurrent);
      }
      return true;
    }
    return true;
  }

  while (isCurrent()) {
    const snapshot = await readSnapshot();
    const { states, pool } = snapshot;
    if (!isCurrent()) return;
    const currentProviderId = toProviderId(ctx.model?.provider);
    const currentIsPool = isOpenAIPoolProvider(currentProviderId) && pool !== undefined;
    const currentState = currentProviderId && !currentIsPool ? states.get(currentProviderId) : undefined;
    const hasAnyStoredAccount = [...states.values()].some((state) => accountNames(state).length > 0);
    const hasSessionDefaultProvider = [...states.values()].some((state) => !isOpenAIPoolProvider(state.id));
    const anySelectionInvalid =
      (pool?.selectionInvalid ?? false) ||
      [...states.values()].some((state) => !isOpenAIPoolProvider(state.id) && state.selectionInvalid);
    const selectionError =
      (session.environmentAccount !== undefined && session.error
        ? "The saved session selection is unavailable, but PI_ACCOUNT remains effective. Unset it and restart Pi to repair via /accounts."
        : session.error) ??
      session.environmentError ??
      (anySelectionInvalid
        ? session.environmentAccount !== undefined
          ? "PI_ACCOUNT names an account that is unavailable for at least one provider. Save it or unset PI_ACCOUNT and restart Pi."
          : "A selected account is no longer available. Choose an account or default to recover."
        : undefined);
    const options = [
      ...mainOptions(snapshot, currentState, currentIsPool, hasAnyStoredAccount, selectionError !== undefined).filter(
        (option) => !fromEnvironment || option === LOGIN_ACTION || option === REMOVE_ACTION,
      ),
      ...([...states.values()].some((provider) => provider.adapter.supportsApiKey) ? [API_KEY_ACTION] : []),
      ...(hasSessionDefaultProvider ? [DEFAULT_ACTION] : []),
    ];
    const choice = await select(
      formatAccountsMenuTitle(ctx, snapshot, hasAnyStoredAccount, selectionError, fromEnvironment),
      options,
    );
    if (choice === undefined) return;
    if (choice === DEFAULT_ACTION) {
      if (await setDefault()) return;
    } else if (choice === REMOVE_ACTION) {
      if (await removeAccount()) return;
    } else if (choice === LOGIN_ACTION || choice === API_KEY_ACTION) {
      const method = choice === API_KEY_ACTION ? "api_key" : "oauth";
      const provider = await selectProvider(
        "Select provider",
        sortedProviderStates(states).filter((provider) => method === "oauth" || provider.adapter.supportsApiKey),
      );
      if (!isCurrent()) return;
      if (!provider) continue;
      const name = await ctx.ui.input(`Name this ${provider.adapter.displayName} account:`, "work", {
        signal: owner.signal,
      });
      if (name !== undefined && isCurrent())
        await handlers.login(provider.adapter, name, owner.signal, isCurrent, method);
      return;
    } else if (currentIsPool && pool && choice === `Switch ${pool.displayName} account`) {
      if (await switchOpenAIPoolAccount()) return;
    } else if (currentState && choice === switchCurrentProviderAction(currentState.adapter)) {
      if (await switchAccount(currentState.id)) return;
    } else {
      while (isCurrent()) {
        const targets = switchableProviderTargets(
          await readSnapshot(),
          currentProviderId,
          selectionError !== undefined,
        );
        const selectedLabel = await select(
          "Select provider",
          targets.map((target) => target.label),
        );
        const target = targets.find((candidate) => candidate.label === selectedLabel);
        if (!target) break;
        if (target.kind === "openai-pool") {
          if (await switchOpenAIPoolAccount()) return;
        } else if (await switchAccount(target.providerId)) {
          return;
        }
      }
    }
  }
}

async function readMenuSnapshot(
  store: AccountStore,
  adapters: Map<AccountProviderId, AccountProviderAdapter>,
  session: AccountMenuSession,
): Promise<MenuSnapshot> {
  const data = await store.readAsync();
  let shared: SharedSelection | undefined;
  let sharedInvalid = false;
  try {
    shared = readSharedSelection(data);
  } catch {
    sharedInvalid = true;
  }
  const states = new Map<AccountProviderId, ProviderMenuState>();
  for (const [id, adapter] of adapters) {
    const state = data.providers[id] ?? { accounts: defineOwnMap({}) };
    const isPool = isOpenAIPoolProvider(id);
    const active = isPool
      ? shared && shared.account !== null && shared.provider === id
        ? shared.account
        : undefined
      : (session.environmentAccount ?? session.selections[id] ?? undefined);
    states.set(id, {
      id,
      adapter,
      active,
      defaultAccount: state.active,
      selectionInvalid:
        (isPool && sharedInvalid) ||
        (!isPool && session.environmentAccount === undefined && session.error !== undefined) ||
        session.environmentError !== undefined ||
        (active !== undefined && !getOwnCredential(state.accounts, active)),
      accounts: state.accounts,
    });
  }
  const poolAdapters = OPENAI_POOL_PROVIDERS.map((id) => adapters.get(id)).filter(
    (adapter): adapter is AccountProviderAdapter => adapter !== undefined,
  );
  if (poolAdapters.length === 0) return { states, pool: undefined };
  const activePool =
    shared && shared.account !== null ? { provider: shared.provider, account: shared.account } : undefined;
  const entries: OpenAIPoolEntry[] = [];
  for (const adapter of poolAdapters) {
    const providerId = adapter.id as OpenAIPoolProviderId;
    const accounts = states.get(providerId)?.accounts ?? {};
    for (const account of Object.keys(accounts)) {
      entries.push({
        provider: providerId,
        adapter,
        account,
        label: formatPoolAccount(providerId, account),
      });
    }
  }
  entries.sort(
    (left, right) => left.account.localeCompare(right.account) || left.provider.localeCompare(right.provider),
  );
  const pool: OpenAIPoolMenuState = {
    displayName: OPENAI_POOL_DISPLAY_NAME,
    adapters: poolAdapters,
    active: activePool,
    selectionInvalid:
      sharedInvalid ||
      session.environmentError !== undefined ||
      session.environmentAccount !== undefined ||
      (activePool !== undefined && (!adapters.has(activePool.provider) || !getPoolCredential(data, activePool))),
    entries,
  };
  return { states, pool };
}

function formatAccountsMenuTitle(
  ctx: ExtensionCommandContext,
  snapshot: MenuSnapshot,
  hasAnyStoredAccount: boolean,
  selectionError?: string,
  fromEnvironment = false,
): string {
  if (!hasAnyStoredAccount && !selectionError && !fromEnvironment) {
    return "Accounts\n\nNo saved accounts yet.\n\nWhat do you want to do?";
  }
  const providerId = toProviderId(ctx.model?.provider);
  const providerName = (providerId && snapshot.states.get(providerId)?.adapter.displayName) || ctx.model?.provider;
  const activeLines: Array<{ label: string; value: string }> = sortedProviderStates(snapshot.states)
    .filter((state) => !isOpenAIPoolProvider(state.id))
    .map((state) => ({
      label: state.adapter.displayName,
      value: state.selectionInvalid
        ? "recovery required"
        : fromEnvironment
          ? "PI_ACCOUNT"
          : (state.active ?? "default"),
    }));
  if (snapshot.pool) {
    activeLines.push({
      label: snapshot.pool.displayName,
      value: snapshot.pool.selectionInvalid
        ? fromEnvironment
          ? "PI_ACCOUNT"
          : "recovery required"
        : snapshot.pool.active
          ? formatPoolAccount(snapshot.pool.active.provider, snapshot.pool.active.account)
          : "default",
    });
  }
  activeLines.sort((left, right) => left.label.localeCompare(right.label));
  return [
    "Accounts",
    ...(fromEnvironment
      ? ["", "Account selection source: PI_ACCOUNT (process override). Unset it and restart Pi to switch accounts."]
      : []),
    ...(selectionError ? ["", `Selection error: ${terminalText(selectionError)}`] : []),
    "",
    "Current model:",
    ctx.model ? terminalText(`${providerName} / ${ctx.model.id}`) : "(none)",
    "",
    "Active accounts:",
    ...activeLines.map((line) => `${line.label}: ${line.value}`),
    "",
    "What do you want to do?",
  ].join("\n");
}

function terminalText(value: string): string {
  return stripVTControlCharacters(value)
    .replace(/[\t\r\n\u0085\u2028\u2029]/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "");
}

function mainOptions(
  snapshot: MenuSnapshot,
  currentState: ProviderMenuState | undefined,
  currentIsPool: boolean,
  hasAnyStoredAccount: boolean,
  selectionInvalid: boolean,
): string[] {
  if (!hasAnyStoredAccount && !selectionInvalid) return [LOGIN_ACTION];
  if (currentIsPool && snapshot.pool && (snapshot.pool.entries.length > 0 || snapshot.pool.selectionInvalid)) {
    return [
      `Switch ${snapshot.pool.displayName} account`,
      LOGIN_ACTION,
      ...(hasAnyStoredAccount ? [REMOVE_ACTION] : []),
      ...(switchableProviderTargets(snapshot, "openai", selectionInvalid).length > 0
        ? [SWITCH_ANOTHER_PROVIDER_ACTION]
        : []),
    ];
  }
  if (currentState && (accountNames(currentState).length > 0 || currentState.selectionInvalid)) {
    return [
      switchCurrentProviderAction(currentState.adapter),
      LOGIN_ACTION,
      ...(hasAnyStoredAccount ? [REMOVE_ACTION] : []),
      ...(switchableProviderTargets(snapshot, currentState.id, selectionInvalid).length > 0
        ? [SWITCH_ANOTHER_PROVIDER_ACTION]
        : []),
    ];
  }
  return [
    LOGIN_ACTION,
    currentState || currentIsPool ? SWITCH_ANOTHER_PROVIDER_ACTION : SWITCH_PROVIDER_ACTION,
    ...(hasAnyStoredAccount ? [REMOVE_ACTION] : []),
  ];
}

function switchCurrentProviderAction(adapter: AccountProviderAdapter): string {
  return `Switch ${adapter.displayName} account`;
}

function sortedProviderStates(states: Map<AccountProviderId, ProviderMenuState>): ProviderMenuState[] {
  return [...states.values()].sort((left, right) => left.adapter.displayName.localeCompare(right.adapter.displayName));
}

function switchableProviderTargets(
  snapshot: MenuSnapshot,
  excludeProviderId?: AccountProviderId,
  includeEmpty = false,
): Array<{ kind: "openai-pool"; label: string } | { kind: "provider"; label: string; providerId: AccountProviderId }> {
  const targets: Array<
    { kind: "openai-pool"; label: string } | { kind: "provider"; label: string; providerId: AccountProviderId }
  > = [];
  for (const state of sortedProviderStates(snapshot.states)) {
    if (isOpenAIPoolProvider(state.id)) continue;
    if (state.id === excludeProviderId) continue;
    if (includeEmpty || accountNames(state).length > 0) {
      targets.push({ kind: "provider", label: state.adapter.displayName, providerId: state.id });
    }
  }
  if (snapshot.pool && !isOpenAIPoolProvider(excludeProviderId) && (includeEmpty || snapshot.pool.entries.length > 0)) {
    targets.push({ kind: "openai-pool", label: snapshot.pool.displayName });
  }
  targets.sort((left, right) => left.label.localeCompare(right.label));
  return targets;
}

function accountNames(state: ProviderMenuState): string[] {
  return Object.keys(state.accounts).sort();
}

function poolBadge(provider: OpenAIPoolProviderId): string {
  return provider === "openai-codex" ? "Codex" : "OpenAI";
}

function formatPoolAccount(provider: OpenAIPoolProviderId, account: string): string {
  return `${account} (${poolBadge(provider)})`;
}

function switchOpenAIPoolOptions(
  pool: OpenAIPoolMenuState,
): Array<{ label: string; adapter: AccountProviderAdapter; accountName: string }> {
  const options: Array<{ label: string; adapter: AccountProviderAdapter; accountName: string }> = [];
  for (const entry of pool.entries) {
    const isCurrentActive =
      !pool.selectionInvalid && pool.active?.provider === entry.provider && pool.active?.account === entry.account;
    if (isCurrentActive) continue;
    options.push({
      label: entry.label,
      adapter: entry.adapter,
      accountName: entry.account,
    });
  }
  const defaultAdapter = pool.adapters[0];
  if (defaultAdapter && (pool.selectionInvalid || pool.active !== undefined)) {
    options.push({
      label: "default",
      adapter: defaultAdapter,
      accountName: "default",
    });
  }
  return options;
}

function switchAccountOptions(activeName: string | undefined, names: string[], selectionInvalid = false): string[] {
  const active = activeName ?? "default";
  return [
    ...names.filter((name) => selectionInvalid || name !== active),
    ...(selectionInvalid || active !== "default" ? ["default"] : []),
  ];
}

function removeAccountOptions(
  states: Map<AccountProviderId, ProviderMenuState>,
  currentProviderId?: AccountProviderId,
): Array<{ label: string; adapter: AccountProviderAdapter; accountName: string }> {
  const providers = sortedProviderStates(states).filter((state) => accountNames(state).length > 0);
  const currentIsPool = isOpenAIPoolProvider(currentProviderId);
  providers.sort((left, right) => {
    const leftPriority = currentIsPool
      ? isOpenAIPoolProvider(left.id)
        ? 0
        : 1
      : left.id === currentProviderId
        ? 0
        : 1;
    const rightPriority = currentIsPool
      ? isOpenAIPoolProvider(right.id)
        ? 0
        : 1
      : right.id === currentProviderId
        ? 0
        : 1;
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;
    return left.adapter.displayName.localeCompare(right.adapter.displayName);
  });
  return providers.flatMap((state) =>
    accountNames(state).map((accountName) => ({
      label: `${state.adapter.displayName} · ${accountName}`,
      adapter: state.adapter,
      accountName,
    })),
  );
}

function toProviderId(value: string | undefined): AccountProviderId | undefined {
  return value && (SUPPORTED_PROVIDER_IDS as readonly string[]).includes(value)
    ? (value as AccountProviderId)
    : undefined;
}
