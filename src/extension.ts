/**
 * Cursor Token Usage — status-bar usage for Cursor token billing.
 * Individual accounts: two pool percentages. Team/Enterprise: included spend vs limit.
 */
import * as vscode from "vscode";
import {
  getAuthSource,
  deleteSecretToken,
  initSecretStorage,
  storeSecretToken,
} from "./api";
import {
  clearCachedToken,
  getCredentialDiagnostics,
  isAutoReadEnabled,
  refreshAutoCredentials,
  setAutoReadEnabled,
} from "./credentials";
import { BudgetMetric, BudgetMonitor } from "./budget";
import { summarizeModels } from "./modelBreakdown";
import { summarizeToday } from "./today";
import { UsageAlert, UsageSnapshot } from "./models";
import { UsagePanel } from "./panel";
import { buildUsageTooltipMarkdown, TooltipMetric } from "./tooltip";
import { UsageTracker } from "./tracker";
import { formatEventCost, formatPct, formatTokens, membershipLabel, shortenModel } from "./treeView";

let pollTimer: NodeJS.Timeout | undefined;
let tracker: UsageTracker;
let mainStatusBar: vscode.StatusBarItem;
let extensionContext: vscode.ExtensionContext;
let windowFocused = true;
let suppressStale = false;
let refreshTask: Promise<void> | undefined;
let refreshNeedsHistory = false;
let budgetMonitor: BudgetMonitor;
let diagnosticsChannel: vscode.OutputChannel;

const STATUS_ICON = "$(graph)";
const CONSENT_KEY = "cursorTokenUsage.localSessionConsent";
const BACKOFF_CAP_SECONDS = 600;
let authBootstrapComplete = false;

export function activate(context: vscode.ExtensionContext): void {
  initSecretStorage(context.secrets);
  extensionContext = context;
  tracker = new UsageTracker();
  budgetMonitor = new BudgetMonitor(context.globalState);
  diagnosticsChannel = vscode.window.createOutputChannel("Cursor Token Usage - Diagnostics");
  context.subscriptions.push(diagnosticsChannel);

  recreateStatusBar();

  tracker.onUpdate = () => {
    updateStatusBar();
    UsagePanel.current?.updateStatus(!suppressStale && !tracker.lastError);
    void checkBudget();
  };
  tracker.onAlert = (alerts) => showAlerts(alerts);

  context.subscriptions.push(
    vscode.commands.registerCommand("cursor-token-usage.showDetails", showDetails),
    vscode.commands.registerCommand("cursor-token-usage.refresh", refresh),
    vscode.commands.registerCommand("cursor-token-usage.setToken", setToken),
    vscode.commands.registerCommand("cursor-token-usage.setPollingInterval", setPollingInterval),
    vscode.commands.registerCommand("cursor-token-usage.setStatusBarAlignment", setStatusBarAlignment),
    vscode.commands.registerCommand("cursor-token-usage.configureAlerts", configureAlerts),
    vscode.commands.registerCommand("cursor-token-usage.configureBudget", configureBudget),
    vscode.commands.registerCommand("cursor-token-usage.showDiagnostics", showDiagnostics),
    vscode.commands.registerCommand("cursor-token-usage.resetLocalSessionConsent", resetLocalSessionConsent),
    vscode.window.onDidChangeWindowState((state) => {
      windowFocused = state.focused;
      startPolling();
      if (state.focused && canPoll()) void tracker.poll();
    }),
    ...(typeof vscode.window.onDidChangeActiveColorTheme === "function"
      ? [vscode.window.onDidChangeActiveColorTheme(() => {
          if (tracker.lastSnapshot) updateStatusBar();
        })]
      : []),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("cursorTokenUsage.budgetAmount") || e.affectsConfiguration("cursorTokenUsage.budgetMetric")) {
        UsagePanel.current?.refresh();
      }
      if (e.affectsConfiguration("cursorTokenUsage.statusBarAlignment")) recreateStatusBar();
      else if (e.affectsConfiguration("cursorTokenUsage")) updateStatusBar();
      if (
        e.affectsConfiguration("cursorTokenUsage.pollingInterval") ||
        e.affectsConfiguration("cursorTokenUsage.showStatusBar") ||
        e.affectsConfiguration("cursorTokenUsage.alertEnabled")
      ) {
        startPolling();
      }
    }),
  );

  void (async () => {
    await ensureSessionConsent();
    authBootstrapComplete = true;
    if (hasPollConsumer()) void tracker.poll(true);
    startPolling();
  })();
}

function canPoll(): boolean {
  return authBootstrapComplete && hasPollConsumer();
}

export function deactivate(): void {
  if (pollTimer) clearTimeout(pollTimer);
}

function hasPollConsumer(): boolean {
  const config = vscode.workspace.getConfiguration("cursorTokenUsage");
  return (
    config.get("showStatusBar", true) ||
    config.get("alertEnabled", true) ||
    !!UsagePanel.current
  );
}

function currentIntervalSeconds(): number {
  const seconds = vscode.workspace.getConfiguration("cursorTokenUsage").get<number>("pollingInterval", 30);
  const base = windowFocused ? Math.max(5, seconds) : Math.max(90, seconds);
  const failures = tracker.consecutiveFailures;
  if (failures <= 0) return base;
  return Math.min(base * 2 ** Math.min(failures, 5), BACKOFF_CAP_SECONDS);
}

function startPolling(): void {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = undefined;
  }
  if (!canPoll()) return;
  pollTimer = setTimeout(() => {
    void tracker.poll().finally(() => startPolling());
  }, currentIntervalSeconds() * 1000);
}

async function ensureSessionConsent(): Promise<void> {
  const stored = extensionContext.globalState.get<string>(CONSENT_KEY);
  if (stored === "granted") {
    setAutoReadEnabled(true);
    return;
  }
  if (stored === "denied") {
    setAutoReadEnabled(false);
    return;
  }

  const allow = vscode.l10n.t("Allow");
  const later = vscode.l10n.t("Not now");
  const deny = vscode.l10n.t("Don't allow");
  const pick = await vscode.window.showInformationMessage(
    vscode.l10n.t(
      "Allow this extension to read the local Cursor session (state.vscdb) to show token usage? The session is sent only to cursor.com. You can also set a token manually.",
    ),
    { modal: true },
    allow,
    later,
    deny,
  );
  if (pick === allow) {
    await extensionContext.globalState.update(CONSENT_KEY, "granted");
    setAutoReadEnabled(true);
    return;
  }
  if (pick === deny) {
    await extensionContext.globalState.update(CONSENT_KEY, "denied");
  }
  setAutoReadEnabled(false);
}

function refresh(): Promise<void> {
  if (UsagePanel.current) refreshNeedsHistory = true;
  if (refreshTask) {
    UsagePanel.current?.setRefreshing(true);
    return refreshTask;
  }
  refreshNeedsHistory = !!UsagePanel.current;
  suppressStale = true;
  mainStatusBar.text = `${STATUS_ICON} …`;
  UsagePanel.current?.setRefreshing(true);
  refreshTask = (async () => {
    try {
      const fullEvents = refreshNeedsHistory;
      await tracker.poll(true, { fullEvents });
      // Opening details during a status-only refresh still needs full history.
      if (!fullEvents && refreshNeedsHistory) await tracker.poll(true, { fullEvents: true });
    } finally {
      suppressStale = false;
      refreshTask = undefined;
      UsagePanel.current?.setRefreshing(false);
      UsagePanel.current?.refresh();
    }
  })();
  return refreshTask;
}

function recreateStatusBar(): void {
  mainStatusBar?.dispose();
  const side = vscode.workspace.getConfiguration("cursorTokenUsage").get<string>("statusBarAlignment", "right");
  const alignment = side === "left" ? vscode.StatusBarAlignment.Left : vscode.StatusBarAlignment.Right;
  mainStatusBar = vscode.window.createStatusBarItem(alignment, 100);
  mainStatusBar.command = "cursor-token-usage.showDetails";
  mainStatusBar.text = `${STATUS_ICON} Token …`;
  mainStatusBar.tooltip = vscode.l10n.t("Click to view details");
  mainStatusBar.show();
  extensionContext.subscriptions.push(mainStatusBar);
  updateStatusBar();
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function usageRatio(snapshot: UsageSnapshot): number | null {
  if (snapshot.displayMode === "overall" && snapshot.overallUsedCents !== null && snapshot.overallLimitCents && snapshot.overallLimitCents > 0) {
    return snapshot.overallUsedCents / snapshot.overallLimitCents;
  }
  if (snapshot.cursorModelsPercent === null && snapshot.otherModelsPercent === null) return null;
  return Math.max(snapshot.cursorModelsPercent ?? 0, snapshot.otherModelsPercent ?? 0) / 100;
}

function updateStatusBar(): void {
  const showMain = vscode.workspace.getConfiguration("cursorTokenUsage").get("showStatusBar", true);
  if (!showMain) {
    mainStatusBar.hide();
    return;
  }
  mainStatusBar.show();

  const snapshot = tracker.lastSnapshot;
  if (!snapshot) {
    const err = tracker.lastError;
    const needToken = isTokenError(err);
    mainStatusBar.text = needToken
      ? `$(key) ${vscode.l10n.t("Set Token")}`
      : err
        ? `$(warning) ${vscode.l10n.t("Token ?")}`
        : `${STATUS_ICON} ${vscode.l10n.t("Loading...")}`;
    mainStatusBar.backgroundColor = err
      ? new vscode.ThemeColor("statusBarItem.warningBackground")
      : undefined;
    mainStatusBar.color = err
      ? new vscode.ThemeColor("statusBarItem.warningForeground")
      : undefined;
    mainStatusBar.tooltip = needToken
      ? vscode.l10n.t("Click to set Session Token")
      : err
        ? `${err}\n${vscode.l10n.t("Click to view details")}`
        : vscode.l10n.t("Loading...");
    return;
  }

  if (snapshot.displayMode === "overall" && snapshot.overallUsedCents !== null && snapshot.overallLimitCents !== null) {
    mainStatusBar.text = `${STATUS_ICON} ${formatCents(snapshot.overallUsedCents)}/${formatCents(snapshot.overallLimitCents)}`;
  } else {
    const c = formatPct(snapshot.cursorModelsPercent, snapshot.isUnlimited);
    const o = formatPct(snapshot.otherModelsPercent, snapshot.isUnlimited);
    mainStatusBar.text = `${STATUS_ICON} C ${c} · O ${o}`;
  }
  const warning = tracker.dataWarning;
  mainStatusBar.tooltip = statusTooltip(snapshot, warning);
  if (warning) {
    mainStatusBar.text = `$(warning) ${mainStatusBar.text.replace(`${STATUS_ICON} `, "")}`;
    mainStatusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    mainStatusBar.color = new vscode.ThemeColor("statusBarItem.warningForeground");
    return;
  }
  const ratio = usageRatio(snapshot);
  if (!snapshot.isUnlimited && ratio !== null && ratio >= 1) {
    mainStatusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
    mainStatusBar.color = new vscode.ThemeColor("statusBarItem.errorForeground");
  } else if (!snapshot.isUnlimited && ratio !== null && ratio >= 0.8) {
    mainStatusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    mainStatusBar.color = new vscode.ThemeColor("statusBarItem.warningForeground");
  } else {
    mainStatusBar.backgroundColor = undefined;
    mainStatusBar.color = undefined;
  }
}

function statusTooltip(snapshot: UsageSnapshot, warning: string | null): vscode.MarkdownString | string {
  const today = summarizeToday(snapshot);
  const markdown = buildUsageTooltipMarkdown({
    title: `Cursor Token Usage · ${membershipLabel(snapshot.membershipType)}`,
    metrics: tooltipMetrics(snapshot),
    models: summarizeModels(snapshot).slice(0, 5).map((row) => ({
      model: shortenModel(row.model),
      requests: String(row.requests),
      tokens: formatTokens(row.tokens),
      cost: row.spendCents === null ? vscode.l10n.t("API did not return a cost") : formatEventCost(row.spendCents),
    })),
    modelHeading: vscode.l10n.t("By Model"),
    modelHeaders: [vscode.l10n.t("Model"), vscode.l10n.t("Requests"), vscode.l10n.t("Tokens"), vscode.l10n.t("Cost")],
    reset: countdownLine(snapshot.billingCycleEnd),
    today: vscode.l10n.t("Today: {0} tokens, {1} requests ({2})", formatTokens(today.tokens), today.requests,
      today.historyComplete ? vscode.l10n.t("loaded history") : vscode.l10n.t("partial history")),
    detailsLabel: vscode.l10n.t("Click to view details"),
    refreshLabel: vscode.l10n.t("Refresh Token Usage"),
    light: tooltipIsLight(),
  });
  const body = warning ? `**${warning}**\n\n${markdown}` : markdown;
  if (typeof vscode.MarkdownString !== "function") return body;
  const tooltip = new vscode.MarkdownString(body, true);
  tooltip.supportHtml = true;
  tooltip.supportThemeIcons = true;
  tooltip.isTrusted = { enabledCommands: ["cursor-token-usage.showDetails", "cursor-token-usage.refresh"] };
  return tooltip;
}

function tooltipIsLight(): boolean {
  const kind = vscode.window.activeColorTheme?.kind;
  const themes = vscode.ColorThemeKind;
  if (!themes || kind === undefined) return false;
  return kind === themes.Light || kind === themes.HighContrastLight;
}

function tooltipMetrics(snapshot: UsageSnapshot): TooltipMetric[] {
  const metrics: TooltipMetric[] = [];
  if (snapshot.displayMode === "overall" && snapshot.overallUsedCents !== null && snapshot.overallLimitCents !== null && snapshot.overallLimitCents > 0) {
    metrics.push({
      label: vscode.l10n.t("Included usage"),
      value: `${formatCents(snapshot.overallUsedCents)} / ${formatCents(snapshot.overallLimitCents)}`,
      ratio: snapshot.isUnlimited ? null : snapshot.overallUsedCents / snapshot.overallLimitCents,
    });
  } else {
    if (snapshot.cursorModelsPercent !== null) {
      metrics.push({
        label: "Cursor Models",
        value: formatPct(snapshot.cursorModelsPercent, snapshot.isUnlimited),
        ratio: snapshot.isUnlimited ? null : snapshot.cursorModelsPercent / 100,
      });
    }
    if (snapshot.otherModelsPercent !== null) {
      metrics.push({
        label: "Other Models",
        value: formatPct(snapshot.otherModelsPercent, snapshot.isUnlimited),
        ratio: snapshot.isUnlimited ? null : snapshot.otherModelsPercent / 100,
      });
    }
  }
  if (snapshot.onDemandEnabled && snapshot.onDemandUsedCents !== null) {
    const limit = snapshot.onDemandLimitCents && snapshot.onDemandLimitCents > 0 ? snapshot.onDemandLimitCents : null;
    metrics.push({
      label: vscode.l10n.t("On-Demand"),
      value: limit ? `${formatCents(snapshot.onDemandUsedCents)} / ${formatCents(limit)}` : formatCents(snapshot.onDemandUsedCents),
      ratio: limit ? snapshot.onDemandUsedCents / limit : null,
    });
  }
  return metrics;
}

function countdownLine(endIso: string): string {
  if (!endIso) return "";
  const msLeft = Math.max(0, Date.parse(endIso) - Date.now());
  const totalSeconds = Math.ceil(msLeft / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  let countdown: string;
  if (days > 0) countdown = vscode.l10n.t("{0}d {1}h", days, hours);
  else if (hours > 0) countdown = vscode.l10n.t("{0}h {1}m", hours, minutes);
  else countdown = vscode.l10n.t("{0}m {1}s", minutes, totalSeconds % 60);
  return vscode.l10n.t("Reset in: {0}", countdown);
}

function isTokenError(err: string | null): boolean {
  return !!err && /session token/i.test(err);
}

function showDetails(): void {
  if (!tracker.lastSnapshot && isTokenError(tracker.lastError)) {
    void setToken();
    return;
  }
  UsagePanel.show(
    extensionContext,
    () => tracker.lastSnapshot,
    () => tracker.dataWarning,
    (command) => {
      if (command === "refresh") void refresh();
      if (command === "token") void setToken();
      if (command === "align") void setStatusBarAlignment();
      if (command === "alerts") void configureAlerts();
      if (command === "budget") void configureBudget();
      if (command === "diagnostics") showDiagnostics();
    },
    () => startPolling(),
  );
  startPolling();
  void refresh();
}

async function setToken(): Promise<void> {
  const token = await vscode.window.showInputBox({
    prompt: vscode.l10n.t("Enter Cursor Session Token (format: userId%3A%3AaccessToken)"),
    placeHolder: "userId%3A%3AaccessToken",
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => {
      if (!v) return null;
      if (!v.includes("%3A%3A")) return vscode.l10n.t("Invalid format (expected userId%3A%3AaccessToken)");
      return null;
    },
  });
  if (token === undefined) return;
  if (token) await storeSecretToken(token);
  else await deleteSecretToken();
  vscode.window.showInformationMessage(token ? vscode.l10n.t("Token saved") : vscode.l10n.t("Token cleared"));
  await refresh();
}

async function setPollingInterval(): Promise<void> {
  const config = vscode.workspace.getConfiguration("cursorTokenUsage");
  const input = await vscode.window.showInputBox({
    prompt: vscode.l10n.t("Set polling interval in seconds (5-300)"),
    value: String(config.get("pollingInterval", 30)),
    validateInput: (v) => {
      const n = parseInt(v, 10);
      return Number.isNaN(n) || n < 5 || n > 300
        ? vscode.l10n.t("Please enter a number between 5 and 300")
        : null;
    },
  });
  if (input !== undefined) {
    await config.update("pollingInterval", parseInt(input, 10), vscode.ConfigurationTarget.Global);
  }
}

async function setStatusBarAlignment(): Promise<void> {
  const config = vscode.workspace.getConfiguration("cursorTokenUsage");
  const current = config.get<string>("statusBarAlignment", "right");
  const pick = await vscode.window.showQuickPick(
    [
      { label: vscode.l10n.t("Left"), description: current === "left" ? "✓" : "", id: "left" },
      { label: vscode.l10n.t("Right"), description: current === "right" ? "✓" : "", id: "right" },
    ],
    { placeHolder: vscode.l10n.t("Status bar side") },
  );
  if (!pick) return;
  await config.update("statusBarAlignment", pick.id, vscode.ConfigurationTarget.Global);
}

async function configureAlerts(): Promise<void> {
  const config = vscode.workspace.getConfiguration("cursorTokenUsage");
  const action = await vscode.window.showQuickPick(
    [
      {
        label: config.get("alertEnabled", true)
          ? vscode.l10n.t("Pause all alerts")
          : vscode.l10n.t("Resume all alerts"),
        id: "toggle",
      },
      { label: vscode.l10n.t("Select monitoring items"), id: "items" },
      { label: vscode.l10n.t("Set thresholds"), id: "thresholds" },
    ],
    { placeHolder: vscode.l10n.t("Configure usage alerts") },
  );
  if (!action) return;
  if (action.id === "toggle") {
    const next = !config.get("alertEnabled", true);
    await config.update("alertEnabled", next, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(next ? vscode.l10n.t("Alerts enabled") : vscode.l10n.t("Alerts disabled"));
    return;
  }
  if (action.id === "items") {
    const current = new Set(config.get<string[]>("alertItems", []));
    const picks = await vscode.window.showQuickPick(
      [
        { label: vscode.l10n.t("New usage requests"), id: "newSession" },
        { label: vscode.l10n.t("Included usage change"), id: "overallSpending" },
        { label: vscode.l10n.t("Cursor Models %"), id: "cursorModels" },
        { label: vscode.l10n.t("Other Models %"), id: "otherModels" },
        { label: vscode.l10n.t("On-Demand spending change"), id: "onDemandSpending" },
        { label: vscode.l10n.t("Total Token consumption change"), id: "totalTokens" },
      ].map((p) => ({ ...p, picked: current.has(p.id) })),
      { canPickMany: true, placeHolder: vscode.l10n.t("Select items to monitor") },
    );
    if (picks) {
      await config.update("alertItems", picks.map((p) => p.id), vscode.ConfigurationTarget.Global);
    }
    return;
  }
  const keys = [
    { id: "newSession", label: vscode.l10n.t("New usage requests") },
    { id: "overallSpending", label: vscode.l10n.t("Included usage change") },
    { id: "cursorModels", label: vscode.l10n.t("Cursor Models %") },
    { id: "otherModels", label: vscode.l10n.t("Other Models %") },
    { id: "onDemandSpending", label: vscode.l10n.t("On-Demand spending change") },
    { id: "totalTokens", label: vscode.l10n.t("Total Token consumption change") },
  ];
  const pick = await vscode.window.showQuickPick(keys, { placeHolder: vscode.l10n.t("Select threshold to configure") });
  if (!pick) return;
  const current = config.get<number>(`alertThreshold.${pick.id}`, 0);
  const unit = pick.id === "cursorModels" || pick.id === "otherModels"
    ? vscode.l10n.t("percentage points")
    : pick.id === "overallSpending" || pick.id === "onDemandSpending"
      ? "USD" : pick.id === "newSession" ? vscode.l10n.t("requests") : "Token";
  const input = await vscode.window.showInputBox({
    prompt: vscode.l10n.t("{0}: increase between successful checks ({1}). 0 alerts on any increase.", pick.label, unit),
    value: String(current),
    validateInput: (v) =>
      !v.trim() || !Number.isFinite(Number(v)) || Number(v) < 0 || Number(v) > 1e12
        ? vscode.l10n.t("Please enter a number between {0} and {1}", 0, 1e12)
        : null,
  });
  if (input !== undefined) {
    await config.update(`alertThreshold.${pick.id}`, Number(input), vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(vscode.l10n.t("Threshold updated: {0} = {1}", pick.label, input));
  }
}

function showAlerts(alerts: UsageAlert[]): void {
  const messages = alerts.map((alert) => {
    switch (alert.type) {
      case "newSession":
        return vscode.l10n.t("Detected {0} new usage request(s)", alert.delta);
      case "cursorModels":
        return vscode.l10n.t("Cursor Models usage increased by {0}%", alert.delta.toFixed(1));
      case "otherModels":
        return vscode.l10n.t("Other Models usage increased by {0}%", alert.delta.toFixed(1));
      case "overallSpending":
        return vscode.l10n.t("Included usage increased by ${0}", alert.delta.toFixed(2));
      case "onDemandSpending":
        return vscode.l10n.t("On-Demand spending increased by ${0}", alert.delta.toFixed(2));
      case "totalTokens":
        return vscode.l10n.t("Token consumption increased by {0}", formatTokens(alert.delta));
      default:
        return "";
    }
  });
  vscode.window.showWarningMessage(`${vscode.l10n.t("Cursor Usage Alert")}: ${messages.join(" · ")}`);
}

async function checkBudget(): Promise<void> {
  const snapshot = tracker.lastSnapshot;
  const config = vscode.workspace.getConfiguration("cursorTokenUsage");
  if (!snapshot || tracker.lastError || !config.get("alertEnabled", true)) return;
  try {
    for (const notice of await budgetMonitor.checkPools(snapshot)) {
      const label = notice.pool === "cursorModels"
        ? vscode.l10n.t("Cursor Models")
        : notice.pool === "otherModels"
          ? vscode.l10n.t("Other Models")
          : vscode.l10n.t("Included usage");
      void vscode.window.showWarningMessage(vscode.l10n.t("Pool alert: {0} reached {1}% ({2})",
        label, notice.milestone, formatPct(notice.percent, false)));
    }
    const notice = await budgetMonitor.check(snapshot, config.get("budgetAmount", 0), config.get<BudgetMetric>("budgetMetric", "onDemand"));
    if (notice) {
      const label = notice.metric === "included" ? vscode.l10n.t("Included usage") : vscode.l10n.t("On-Demand");
      void vscode.window.showWarningMessage(vscode.l10n.t("Amount alert: {0} reached {1}% ({2} / {3})",
        label, notice.milestone, formatCents(notice.usedCents!), formatCents(notice.budgetCents)));
    }
  } catch {
    void vscode.window.showWarningMessage(vscode.l10n.t("Could not save the amount-alert state. The alert will be retried on the next poll."));
  }
}

async function configureBudget(): Promise<void> {
  const config = vscode.workspace.getConfiguration("cursorTokenUsage");
  const metric = await vscode.window.showQuickPick([
    { label: vscode.l10n.t("On-Demand"), id: "onDemand" },
    { label: vscode.l10n.t("Included usage"), id: "included" },
  ].map(item => ({ ...item, description: config.get("budgetMetric", "onDemand") === item.id ? "✓" : "" })),
  { placeHolder: vscode.l10n.t("Choose which billing-cycle amount to monitor") });
  if (!metric) return;
  const amount = await vscode.window.showInputBox({
    prompt: vscode.l10n.t("Amount alert in USD (0 disables this alert)"),
    value: String(config.get("budgetAmount", 0)),
    validateInput: value => {
      const number = Number(value);
      return !value.trim() || !Number.isFinite(number) || number < 0 || number > 1e9 ||
        Math.abs(number * 100 - Math.round(number * 100)) > 0.00001
        ? vscode.l10n.t("Enter a non-negative USD amount with at most two decimal places (maximum 1000000000)") : null;
    },
  });
  if (amount === undefined) return;
  await config.update("budgetMetric", metric.id, vscode.ConfigurationTarget.Global);
  await config.update("budgetAmount", Number(amount), vscode.ConfigurationTarget.Global);
  UsagePanel.current?.refresh();
  await checkBudget();
}

async function resetLocalSessionConsent(): Promise<void> {
  const confirm = vscode.l10n.t("Reset and ask again");
  const cancel = vscode.l10n.t("Cancel");
  const pick = await vscode.window.showWarningMessage(
    vscode.l10n.t(
      "This clears your choice about reading the local Cursor session. You will be asked again after you reload the window, or you can allow access immediately.",
    ),
    confirm,
    cancel,
  );
  if (pick !== confirm) return;
  await extensionContext.globalState.update(CONSENT_KEY, undefined);
  clearCachedToken();
  setAutoReadEnabled(false);
  const allowNow = vscode.l10n.t("Allow now");
  const reloadLater = vscode.l10n.t("Reload later");
  const after = await vscode.window.showInformationMessage(
    vscode.l10n.t("Local session consent was reset."),
    allowNow,
    reloadLater,
  );
  if (after === allowNow) {
    await ensureSessionConsent();
    if (hasPollConsumer()) void tracker.poll(true);
  }
}

async function showDiagnostics(): Promise<void> {
  if (isAutoReadEnabled()) {
    await refreshAutoCredentials();
  }
  const diag = tracker.diagnostics;
  const snapshot = tracker.lastSnapshot;
  const creds = getCredentialDiagnostics();
  const stateLabels: Record<string, string> = {
    unknown: vscode.l10n.t("Unknown (poll did not finish)"),
    notRequested: vscode.l10n.t("Not requested"), pending: vscode.l10n.t("Pending"),
    ok: vscode.l10n.t("Succeeded"), failed: vscode.l10n.t("Failed or unavailable"), partial: vscode.l10n.t("Partial history"),
  };
  const source = getAuthSource();
  const sourceLabel = source === "auto" ? vscode.l10n.t("Local Cursor session")
    : source === "manual" ? vscode.l10n.t("Manually supplied token") : vscode.l10n.t("Unavailable");
  const storageLabels: Record<string, string> = {
    unknown: vscode.l10n.t("Unknown (not read yet)"),
    missing: vscode.l10n.t("No (missing)"),
    plaintext: vscode.l10n.t("No (plaintext)"),
    safeStorage: vscode.l10n.t("Yes (cursor-safe-storage)"),
  };
  const encryptedLabel =
    storageLabels[creds.accessTokenStorage] ?? creds.accessTokenStorage;
  const decryptLabels: Record<string, string> = {
    notAttempted: vscode.l10n.t("Not attempted"),
    missing: vscode.l10n.t("Missing from database"),
    plain: vscode.l10n.t("Succeeded (plaintext)"),
    decrypted: vscode.l10n.t("Succeeded (decrypted)"),
    failed: vscode.l10n.t("Failed"),
  };
  const userIdLabels: Record<string, string> = {
    sentry: vscode.l10n.t("Sentry or session JSON"),
    scopedProfile: vscode.l10n.t("cachedScopedProfile.authId"),
    signUpId: vscode.l10n.t("cachedSignUpId"),
  };
  const userIdLabel =
    creds.userIdSource && userIdLabels[creds.userIdSource]
      ? userIdLabels[creds.userIdSource]
      : vscode.l10n.t("Unavailable");
  const date = (value: Date | null) => value?.toLocaleString() || vscode.l10n.t("Never");
  const lines = [
    vscode.l10n.t("Connection diagnostics"),
    vscode.l10n.t("Captured at: {0}", new Date().toLocaleString()),
    vscode.l10n.t("Authentication source: {0}", sourceLabel),
    vscode.l10n.t("Auto-read enabled: {0}", creds.autoReadEnabled ? vscode.l10n.t("Yes") : vscode.l10n.t("No")),
    vscode.l10n.t("Encrypted token in database: {0}", encryptedLabel),
    vscode.l10n.t("Token decrypt: {0}", decryptLabels[creds.decryptOutcome] ?? creds.decryptOutcome),
    creds.decryptError ? vscode.l10n.t("Decrypt detail: {0}", creds.decryptError) : "",
    vscode.l10n.t("User ID source: {0}", userIdLabel),
    vscode.l10n.t("Last attempt: {0}", date(diag.lastAttempt)),
    vscode.l10n.t("Last successful summary: {0}", date(diag.lastSuccess)),
    vscode.l10n.t("Usage summary: {0}", stateLabels[diag.summary]),
    vscode.l10n.t("Usage events: {0}", stateLabels[diag.events]),
    vscode.l10n.t("Model totals: {0}", stateLabels[diag.aggregations]),
    vscode.l10n.t("Consecutive failures: {0}", diag.failures),
    vscode.l10n.t("Polling: {0}", !hasPollConsumer() ? vscode.l10n.t("Paused") : diag.running ? vscode.l10n.t("In progress") : vscode.l10n.t("Waiting")),
    vscode.l10n.t("Current polling interval: {0}s", currentIntervalSeconds()),
    vscode.l10n.t("Cached events: {0} ({1})", snapshot?.events.length || 0,
      snapshot?.eventsComplete ? vscode.l10n.t("Complete") : vscode.l10n.t("Incomplete or unavailable")),
    tracker.dataWarning || "",
    vscode.l10n.t("Run Refresh Token Usage, then reopen diagnostics to see updated results."),
  ];
  diagnosticsChannel.clear();
  diagnosticsChannel.appendLine(lines.filter(Boolean).join("\n"));
  diagnosticsChannel.show(true);
}
