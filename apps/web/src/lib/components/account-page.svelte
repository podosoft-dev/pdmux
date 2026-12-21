<script lang="ts">
  import PageHeader from "#lib/components/page-header.svelte";
  import StatusChip from "#lib/components/status-chip.svelte";
  import InfoHint from "#lib/components/info-hint.svelte";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import IdCardIcon from "@lucide/svelte/icons/id-card";
  import ShieldIcon from "@lucide/svelte/icons/shield";
  import Link2Icon from "@lucide/svelte/icons/link-2";
  import MonitorSmartphoneIcon from "@lucide/svelte/icons/monitor-smartphone";
  import KeyRoundIcon from "@lucide/svelte/icons/key-round";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import RectangleEllipsisIcon from "@lucide/svelte/icons/rectangle-ellipsis";
  import ShieldCheckIcon from "@lucide/svelte/icons/shield-check";
  import FingerprintIcon from "@lucide/svelte/icons/fingerprint";
  import UserRoundCheckIcon from "@lucide/svelte/icons/user-round-check";
  import MailCheckIcon from "@lucide/svelte/icons/mail-check";
  import MailWarningIcon from "@lucide/svelte/icons/mail-warning";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import CircleMinusIcon from "@lucide/svelte/icons/circle-minus";
  import CircleDotIcon from "@lucide/svelte/icons/circle-dot";
  import CalendarIcon from "@lucide/svelte/icons/calendar";
  import Building2Icon from "@lucide/svelte/icons/building-2";
  import GlobeIcon from "@lucide/svelte/icons/globe";
  import TypeIcon from "@lucide/svelte/icons/type";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { KeyRound, Trash2 } from "@lucide/svelte";
  import { goto, invalidateAll } from "$app/navigation";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import DataTable, { type DataTableColumn, type SortState, DEFAULT_PAGE_SIZE } from "#lib/components/data-table.svelte";
  import { deviceLabel } from "#lib/device-label.js";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api.js";
  import { listAccountSessions, revokeAccountSession, type AccountSession } from "#lib/account-sessions.js";
  import {
    createApiKey as createAccountApiKey,
    grantableScopes,
    grantableTiers,
    hasAdminRole,
    listApiKeys,
    listApiKeyScopes,
    messageAt,
    revokeApiKey,
    type ApiKeyScope,
    type ApiKeyTier,
    type ApiKeyView,
  } from "#lib/api-keys.js";
  import { KeysetPages } from "#lib/admin/sessions.js";
  import { getI18n, fmt, formatDateTime } from "#lib/i18n/index.js";
  import { roleLabel } from "#lib/admin/roles.js";
  import { untrack } from "svelte";
  import type { LucideIcon } from "@lucide/svelte";
  import type { SessionUser } from "../../app.d.ts";
  import { moduleAccountSections } from "#lib/admin/registry.svelte.js";
  import ImpersonationBanner from "./impersonation-banner.svelte";
  import UserAvatar from "./user-avatar.svelte";
  import AccountLanguage from "./account-language.svelte";
  import {
    ApiError,
    PROFILE_IMAGE_DIMENSIONS_INVALID,
    PROFILE_IMAGE_POLICY,
    PROFILE_IMAGE_REQUIRED,
    PROFILE_IMAGE_TOO_LARGE,
    PROFILE_IMAGE_TYPE_INVALID,
    type Capabilities,
    type ProfileImageResponse,
  } from "@podosoft/podokit-api-client";

  let {
    data,
    accountPath = "/account",
    returnPath = "/",
  }: {
    data: {
      user: SessionUser;
      currentSessionId: string | null;
      capabilities: Capabilities;
      /** Set by the /account load while an administrator acts as this user. */
      showImpersonationBanner?: boolean;
    };
    accountPath?: string;
    returnPath?: string;
  } = $props();
  const i18n = getI18n();

  // Optional features (resolved by the layout) so we only show enabled sections.
  const caps = $derived(data.capabilities);

  type SectionKey = "profile" | "security" | "connected" | "sessions" | "apiKeys" | "danger";
  const navIcons: Record<SectionKey, LucideIcon> = {
    profile: IdCardIcon,
    security: ShieldIcon,
    connected: Link2Icon,
    sessions: MonitorSmartphoneIcon,
    apiKeys: KeyRoundIcon,
    danger: TriangleAlertIcon,
  };
  // Built-in sections, then the ones modules register (registry.svelte.ts), then the danger zone.
  let section = $state<string>("profile");
  const navItems = $derived<string[]>([
    "profile",
    "security",
    ...(caps.providers.length ? (["connected"] as const) : []),
    "sessions",
    ...(caps.apiKey ? (["apiKeys"] as const) : []),
    ...moduleAccountSections.map((entry) => entry.value),
    ...(caps.deleteAccount ? (["danger"] as const) : []),
  ]);
  const moduleSection = $derived(moduleAccountSections.find((entry) => entry.value === section));

  function navLabel(key: string): string {
    const extra = moduleAccountSections.find((entry) => entry.value === key);
    return extra ? extra.label(i18n.t) : i18n.t.account.nav[key as SectionKey];
  }

  function navIcon(key: string): LucideIcon | undefined {
    const extra = moduleAccountSections.find((entry) => entry.value === key);
    return extra ? extra.icon : navIcons[key as SectionKey];
  }

  // Profile — seed the editable fields from the initial user value.
  let name = $state(untrack(() => data.user.name));
  let username = $state(untrack(() => data.user.username ?? ""));
  let savingProfile = $state(false);
  let profileImage = $state<string | null>(untrack(() => data.user.image ?? null));
  let profileImageInput = $state<HTMLInputElement | null>(null);
  let profileImageBusy = $state(false);
  const profileImageAccept = PROFILE_IMAGE_POLICY.mimeTypes.join(",");
  const profileImageHint = fmt(i18n.t.account.profileImageHint, {
    size: PROFILE_IMAGE_POLICY.maxBytes / 1024 / 1024,
    width: PROFILE_IMAGE_POLICY.maxWidth,
    height: PROFILE_IMAGE_POLICY.maxHeight,
  });
  const nameChanged = $derived(
    (name.trim() !== "" && name !== data.user.name) || (caps.username && username !== (data.user.username ?? "")),
  );
  async function saveProfile(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    savingProfile = true;
    // Only send username when it's set and actually changed — updateUser rejects
    // an empty username, which would block name-only edits for users without one.
    const usernameChanged = caps.username && username.trim() !== "" && username !== (data.user.username ?? "");
    const { error } = await api.auth.updateUser({ name, ...(usernameChanged ? { username: username.trim() } : {}) });
    savingProfile = false;
    if (error) toast.error(error.message ?? i18n.t.account.saveFailed);
    else toast.success(i18n.t.account.saved);
  }

  function profileImageErrorMessage(code: string): string {
    switch (code) {
      case PROFILE_IMAGE_REQUIRED:
        return i18n.t.account.profileImageRequired;
      case PROFILE_IMAGE_TOO_LARGE:
        return i18n.t.account.profileImageTooLarge;
      case PROFILE_IMAGE_DIMENSIONS_INVALID:
        return i18n.t.account.profileImageDimensionsInvalid;
      case PROFILE_IMAGE_TYPE_INVALID:
        return i18n.t.account.profileImageTypeInvalid;
      default:
        return i18n.t.account.profileImageFailed;
    }
  }

  function imageDimensions(file: File): Promise<{ width: number; height: number }> {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const image = new Image();
      image.onload = () => {
        URL.revokeObjectURL(url);
        resolve({ width: image.naturalWidth, height: image.naturalHeight });
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Invalid image"));
      };
      image.src = url;
    });
  }

  async function validateProfileImageSelection(file: File): Promise<string | null> {
    if (!(PROFILE_IMAGE_POLICY.mimeTypes as readonly string[]).includes(file.type)) {
      return PROFILE_IMAGE_TYPE_INVALID;
    }
    if (file.size > PROFILE_IMAGE_POLICY.maxBytes) return PROFILE_IMAGE_TOO_LARGE;
    try {
      const dimensions = await imageDimensions(file);
      if (
        dimensions.width > PROFILE_IMAGE_POLICY.maxWidth
        || dimensions.height > PROFILE_IMAGE_POLICY.maxHeight
      ) {
        return PROFILE_IMAGE_DIMENSIONS_INVALID;
      }
    } catch {
      return PROFILE_IMAGE_TYPE_INVALID;
    }
    return null;
  }

  async function uploadProfileImage(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    const validationCode = await validateProfileImageSelection(file);
    if (validationCode) return void toast.error(profileImageErrorMessage(validationCode));

    profileImageBusy = true;
    try {
      const form = new FormData();
      form.set("file", file, file.name);
      const response = await api.postForm<ProfileImageResponse>("/account/profile-image", form);
      profileImage = response.image;
      toast.success(i18n.t.account.profileImageUpdated);
      await invalidateAll();
    } catch (error: unknown) {
      toast.error(profileImageErrorMessage(error instanceof ApiError ? error.code : ""));
    } finally {
      profileImageBusy = false;
    }
  }

  async function removeProfileImage(): Promise<void> {
    profileImageBusy = true;
    try {
      const response = await api.del<ProfileImageResponse>("/account/profile-image");
      profileImage = response.image;
      toast.success(i18n.t.account.profileImageRemoved);
      await invalidateAll();
    } catch (error: unknown) {
      toast.error(profileImageErrorMessage(error instanceof ApiError ? error.code : ""));
    } finally {
      profileImageBusy = false;
    }
  }

  // Phone number — register + verify with an SMS code (dev delivery is a stub).
  let phone = $state(untrack(() => data.user.phoneNumber ?? ""));
  let phoneCode = $state("");
  let phoneOtpSent = $state(false);
  let phoneBusy = $state(false);
  async function sendPhoneOtp(): Promise<void> {
    phoneBusy = true;
    const { error } = await api.auth.phoneNumber.sendOtp({ phoneNumber: phone });
    phoneBusy = false;
    if (error) return void toast.error(error.message ?? i18n.t.account.saveFailed);
    phoneOtpSent = true;
    toast.success(i18n.t.account.phoneCodeSent);
  }
  async function verifyPhone(): Promise<void> {
    phoneBusy = true;
    // updatePhoneNumber: save the verified number on the current user (without it,
    // verify follows the sign-in path and never associates the phone).
    const { error } = await api.auth.phoneNumber.verify({ phoneNumber: phone, code: phoneCode, updatePhoneNumber: true });
    phoneBusy = false;
    if (error) return void toast.error(error.message ?? i18n.t.account.saveFailed);
    phoneOtpSent = false;
    phoneCode = "";
    toast.success(i18n.t.account.phoneVerified);
    await goto(accountPath, { invalidateAll: true });
  }

  // Email change — when verification is on, better-auth emails an approval link
  // to the current address; otherwise the address switches immediately.
  let newEmail = $state(untrack(() => data.user.email));
  let changingEmail = $state(false);
  const emailChanged = $derived(newEmail.trim() !== "" && newEmail !== data.user.email);
  async function changeEmail(): Promise<void> {
    changingEmail = true;
    const { error } = await api.auth.changeEmail({ newEmail, callbackURL: `${location.origin}${returnPath}` });
    changingEmail = false;
    if (error) return void toast.error(error.message ?? i18n.t.account.saveFailed);
    toast.success(caps.emailVerification ? i18n.t.account.emailChangePending : i18n.t.account.emailChanged);
  }

  // Email verification — resend the confirmation link to the current address.
  let verifying = $state(false);
  async function resendVerification(): Promise<void> {
    verifying = true;
    const { error } = await api.auth.sendVerificationEmail({ email: data.user.email, callbackURL: `${location.origin}${returnPath}` });
    verifying = false;
    if (error) toast.error(error.message ?? i18n.t.auth.requestFailed);
    else toast.success(i18n.t.auth.verifySent);
  }

  // Security — change password
  let currentPassword = $state("");
  let newPassword = $state("");
  let confirmNewPassword = $state("");
  let changing = $state(false);
  async function changePassword(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    // Checked here rather than by the API, which only sees one new password and
    // has no way to know it is not the one that was meant.
    if (newPassword !== confirmNewPassword) {
      toast.error(i18n.t.account.passwordMismatch);
      return;
    }
    changing = true;
    const { error } = await api.auth.changePassword({ currentPassword, newPassword, revokeOtherSessions: true });
    changing = false;
    if (error) toast.error(error.message ?? i18n.t.account.changeFailed);
    else {
      toast.success(i18n.t.account.changed);
      currentPassword = "";
      newPassword = "";
      confirmNewPassword = "";
      await loadSessions();
    }
  }

  // Security — two-factor
  let twoFaOn = $state<boolean>(untrack(() => data.user.twoFactorEnabled ?? false));
  let twoFaPassword = $state("");
  let twoFaCode = $state("");
  let twoFaBusy = $state(false);
  let setup = $state<{ totpURI: string; backupCodes: string[] } | null>(null);
  // Render the otpauth URI as a scannable QR image (data URL) during setup.
  let qrDataUrl = $state("");
  $effect(() => {
    const uri = setup?.totpURI;
    qrDataUrl = "";
    if (!uri) return;
    let active = true;
    import("qrcode")
      .then(({ toDataURL }) => toDataURL(uri, { margin: 4, width: 176 }))
      .then((url) => {
        if (active && setup?.totpURI === uri) qrDataUrl = url;
      })
      .catch(() => {
        if (active) qrDataUrl = "";
      });
    return () => {
      active = false;
    };
  });
  async function enable2fa(): Promise<void> {
    twoFaBusy = true;
    const { data: res, error } = await api.auth.twoFactor.enable({ password: twoFaPassword });
    twoFaBusy = false;
    if (error) return void toast.error(error.message ?? i18n.t.account.changeFailed);
    if (!res || !("totpURI" in res) || !res.totpURI || !Array.isArray(res.backupCodes)) {
      return void toast.error(i18n.t.account.changeFailed);
    }
    setup = { totpURI: res.totpURI, backupCodes: res.backupCodes };
  }
  async function verify2fa(): Promise<void> {
    twoFaBusy = true;
    const { error } = await api.auth.twoFactor.verifyTotp({ code: twoFaCode });
    twoFaBusy = false;
    if (error) return void toast.error(error.message ?? i18n.t.account.changeFailed);
    twoFaOn = true;
    setup = null;
    twoFaPassword = "";
    twoFaCode = "";
    toast.success(i18n.t.account.twoFactorEnabled);
  }
  async function disable2fa(): Promise<void> {
    twoFaBusy = true;
    const { error } = await api.auth.twoFactor.disable({ password: twoFaPassword });
    twoFaBusy = false;
    if (error) return void toast.error(error.message ?? i18n.t.account.changeFailed);
    twoFaOn = false;
    twoFaPassword = "";
    regenCodes = null;
    toast.success(i18n.t.account.twoFactorDisabled);
  }
  // Backup codes: regenerate a fresh set (invalidating the old ones) and download.
  let regenCodes = $state<string[] | null>(null);
  async function regenerateBackupCodes(): Promise<void> {
    twoFaBusy = true;
    const { data: res, error } = await api.auth.twoFactor.generateBackupCodes({ password: twoFaPassword });
    twoFaBusy = false;
    if (error) return void toast.error(error.message ?? i18n.t.account.changeFailed);
    regenCodes = (res?.backupCodes ?? []) as string[];
    twoFaPassword = "";
    toast.success(i18n.t.account.backupCodesRegenerated);
  }
  function downloadBackupCodes(codes: string[]): void {
    const blob = new Blob([codes.join("\n") + "\n"], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "backup-codes.txt";
    a.click();
    URL.revokeObjectURL(url);
  }

  // Passkeys (WebAuthn) — passwordless credentials bound to this device/browser.
  type Passkey = { id: string; name: string | null; createdAt: string | Date };
  let passkeys = $state<Passkey[]>([]);
  let passkeysPage = $state(1);
  let passkeysSort = $state<SortState | null>(null);
  const passkeysColumns: DataTableColumn<Passkey>[] = [
    { key: "name", label: i18n.t.passkeys.name, icon: TypeIcon, sortable: true, value: (p) => p.name ?? "" },
    { key: "createdAt", label: i18n.t.passkeys.created, icon: CalendarIcon, sortable: true, value: (p) => new Date(p.createdAt).getTime() },
    { key: "actions", label: "", class: "w-10" },
  ];
  let newPasskeyName = $state("");
  let passkeyBusy = $state(false);
  async function loadPasskeys(): Promise<void> {
    if (!caps.passkey) return;
    const { data: res } = await api.auth.passkey.listUserPasskeys();
    passkeys = (res ?? []) as Passkey[];
  }
  async function registerPasskey(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    passkeyBusy = true;
    // Triggers the browser WebAuthn ceremony (navigator.credentials.create).
    const { error } = await api.auth.passkey.addPasskey({ name: newPasskeyName.trim() || undefined });
    passkeyBusy = false;
    if (error) return void toast.error(error.message ?? i18n.t.passkeys.addFailed);
    newPasskeyName = "";
    toast.success(i18n.t.passkeys.added);
    await loadPasskeys();
  }
  async function deletePasskey(id: string): Promise<void> {
    passkeyBusy = true;
    const { error } = await api.auth.passkey.deletePasskey({ id });
    passkeyBusy = false;
    if (error) return void toast.error(error.message ?? i18n.t.passkeys.removeFailed);
    toast.success(i18n.t.passkeys.removed);
    await loadPasskeys();
  }

  // Connected accounts
  type Account = { id: string; providerId: string; accountId: string };
  let accounts = $state<Account[]>([]);
  async function loadAccounts(): Promise<void> {
    const { data: res } = await api.auth.listAccounts();
    accounts = (res ?? []) as Account[];
  }
  const linkedProviders = $derived(new Set(accounts.map((a) => a.providerId)));
  async function connect(provider: string): Promise<void> {
    const { data: res, error } = await api.auth.linkSocial({ provider, callbackURL: accountPath });
    if (error) return void toast.error(error.message ?? i18n.t.account.saveFailed);
    if (res?.url) window.location.href = res.url;
  }
  async function disconnect(provider: string): Promise<void> {
    const account = accounts.find((a) => a.providerId === provider);
    if (!account) return;
    const { error } = await api.auth.unlinkAccount({ accountId: account.id });
    if (error) toast.error(error.message ?? i18n.t.account.saveFailed);
    else {
      toast.success(i18n.t.account.disconnected);
      await loadAccounts();
    }
  }

  // Danger — delete account
  let deleteOpen = $state(false);
  let deletePassword = $state("");
  let deleteBusy = $state(false);
  async function deleteAccount(): Promise<void> {
    deleteBusy = true;
    const { error } = await api.auth.deleteUser({ password: deletePassword });
    deleteBusy = false;
    if (error) return void toast.error(error.message ?? i18n.t.account.saveFailed);
    toast.success(i18n.t.account.accountDeleted);
    await goto("/login", { invalidateAll: true });
  }

  // Sessions — this user's own devices. The API pages them, because Better Auth's
  // /list-sessions returns at most 100 and could leave out the current one.
  /** Better Auth's code for "this session is older than `session.freshAge`". */
  const SESSION_NOT_FRESH = "SESSION_NOT_FRESH";
  type Session = AccountSession & { current: boolean };
  const PAGE_SIZE = DEFAULT_PAGE_SIZE;
  // The API pages newest first by keyset, so the order is fixed rather than sortable.
  const sessionsSort: SortState = { key: "createdAt", dir: "desc" };
  const sessionPages = new KeysetPages();
  let sessions = $state<Session[]>([]);
  let sessionsTotal = $state(0);
  let sessionsPagerTotal = $state(0);
  let sessionsPage = $state(1);
  let busy = $state(false);
  let latestSessionsRequest = 0;
  const sessionsColumns: DataTableColumn<Session>[] = [
    { key: "userAgent", label: i18n.t.sessions.device, icon: MonitorSmartphoneIcon },
    { key: "ipAddress", label: i18n.t.sessions.ip, icon: GlobeIcon },
    { key: "createdAt", label: i18n.t.sessions.since, icon: CalendarIcon },
    { key: "status", label: i18n.t.sessions.status, icon: CircleDotIcon },
    { key: "actions", label: "", class: "w-10" },
  ];
  /**
   * True when the session is too old to list sessions.
   *
   * The API keeps better-auth's freshness rule for listing sessions, and
   * `session.freshAge` defaults to 24 hours. So for anyone who signed in yesterday —
   * which is most people, most of the time — the list answers 403
   * `SESSION_NOT_FRESH`. It is not a failure to report as one: the tab has to say what
   * happened and what to do, or it is a blank table under an untranslated toast.
   */
  let sessionsStale = $state(false);
  async function signOutToRefresh(): Promise<void> {
    busy = true;
    await api.auth.signOut();
    await goto("/login", { invalidateAll: true });
  }
  /** Loads one page; the current session leads the first. A newer request supersedes any in flight. */
  async function loadSessions(target = 1): Promise<void> {
    if (target === 1) sessionPages.reset();
    const cursor = sessionPages.cursorFor(target);
    if (cursor === undefined) return;
    const request = ++latestSessionsRequest;
    try {
      const result = await listAccountSessions(api, { limit: PAGE_SIZE, cursor });
      if (request !== latestSessionsRequest) return;
      // A revoke can empty the last page; show the one before it instead.
      if (result.items.length === 0 && target > 1) return loadSessions(target - 1);
      sessionsStale = false;
      sessionPages.record(target, result.nextCursor);
      const others = result.items.map((s) => ({ ...s, current: false }));
      sessions = target === 1 && result.current ? [{ ...result.current, current: true }, ...others] : others;
      sessionsTotal = result.total;
      sessionsPagerTotal = sessionPages.pagerTotal(result.total - (result.current ? 1 : 0), PAGE_SIZE);
      sessionsPage = target;
    } catch (error) {
      if (request !== latestSessionsRequest) return;
      if (error instanceof ApiError && error.code === SESSION_NOT_FRESH) {
        // Explained in the panel below, not thrown at the corner of the screen.
        sessionsStale = true;
        sessions = [];
        return;
      }
      toast.error(i18n.t.sessions.loadFailed);
    }
  }
  async function revoke(id: string): Promise<void> {
    busy = true;
    try {
      await revokeAccountSession(api, id);
      toast.success(i18n.t.sessions.revoked);
      await loadSessions(sessionsPage);
    } catch {
      toast.error(i18n.t.sessions.revokeFailed);
    } finally {
      busy = false;
    }
  }
  async function signOutOthers(): Promise<void> {
    busy = true;
    const { error } = await api.auth.revokeOtherSessions();
    busy = false;
    if (error) toast.error(error.message ?? i18n.t.sessions.revokeFailed);
    else {
      toast.success(i18n.t.sessions.othersRevoked);
      await loadSessions();
    }
  }

  // Multi-account: other accounts signed in on this browser (multiSession plugin).
  type DeviceSession = { session: { token: string }; user: { id: string; email: string; name: string } };
  let deviceSessions = $state<DeviceSession[]>([]);
  async function loadDeviceSessions(): Promise<void> {
    if (!caps.multiSession) return;
    const { data: res } = await api.auth.multiSession.listDeviceSessions();
    deviceSessions = (res ?? []) as DeviceSession[];
  }
  async function switchAccount(token: string): Promise<void> {
    busy = true;
    const { error } = await api.auth.multiSession.setActive({ sessionToken: token });
    busy = false;
    if (error) return void toast.error(error.message ?? i18n.t.sessions.switchFailed);
    await goto(returnPath, { invalidateAll: true });
  }

  // Personal API keys. Each has one access tier and the scopes the app
  // registered; the server sets both and shows the key once on creation.
  type ApiKey = ApiKeyView;
  let apiKeys = $state<ApiKey[]>([]);
  let apiKeyScopes = $state<ApiKeyScope[]>([]);
  let apiKeysPage = $state(1);
  let apiKeysSort = $state<SortState | null>(null);
  const keyAdmin = $derived(hasAdminRole(data.user.role));
  const keyTiers = $derived(grantableTiers(keyAdmin));
  const keyScopes = $derived(grantableScopes(apiKeyScopes, keyAdmin));
  const tierLabel = (tier: ApiKeyTier | null): string => (tier ? i18n.t.apiKeys.tiers[tier] : i18n.t.apiKeys.noAccess);
  const scopeLabel = (id: string): string => {
    const scope = apiKeyScopes.find((entry) => entry.id === id);
    return scope ? messageAt(i18n.t, scope.labelKey, id) : id;
  };
  // A key made while an organization is active works only there, so the form and
  // the list both say which one.
  let keyOrganizations = $state<{ id: string; name: string }[]>([]);
  let activeOrganizationId = $state<string | null>(null);
  const newKeyOrganization = $derived(keyOrganizations.find(({ id }) => id === activeOrganizationId)?.name ?? null);
  const keyOrganizationLabel = (id: string | null): string =>
    id === null ? i18n.t.apiKeys.anyOrganization : (keyOrganizations.find((entry) => entry.id === id)?.name ?? i18n.t.apiKeys.formerOrganization);
  const apiKeysColumns = $derived<DataTableColumn<ApiKey>[]>([
    { key: "name", label: i18n.t.apiKeys.name, icon: TypeIcon, sortable: true, value: (k) => k.name ?? "" },
    { key: "keyColumn", label: i18n.t.apiKeys.keyColumn, icon: KeyRoundIcon },
    { key: "tier", label: i18n.t.apiKeys.tier, icon: ShieldIcon, sortable: true, value: (k) => k.tier ?? "" },
    { key: "scopes", label: i18n.t.apiKeys.scopes, icon: ShieldCheckIcon },
    ...(caps.organization
      ? [{ key: "organization", label: i18n.t.apiKeys.organization, icon: Building2Icon, sortable: true, value: (k: ApiKey) => keyOrganizationLabel(k.organizationId) }]
      : []),
    { key: "createdAt", label: i18n.t.apiKeys.created, icon: CalendarIcon, sortable: true, value: (k) => new Date(k.createdAt).getTime() },
    { key: "actions", label: "", class: "w-10" },
  ]);
  let newKeyName = $state("");
  let newKeyTier = $state<ApiKeyTier>("read");
  let newKeyScopes = $state<string[]>([]);
  let createdKey = $state<string | null>(null);
  let keyBusy = $state(false);
  function toggleKeyScope(id: string, checked: boolean): void {
    newKeyScopes = checked ? [...new Set([...newKeyScopes, id])] : newKeyScopes.filter((scope) => scope !== id);
  }
  async function loadApiKeys(): Promise<void> {
    if (!caps.apiKey) return;
    try {
      if (caps.organization) {
        const [organizations, session] = await Promise.all([api.auth.organization.list(), api.auth.getSession()]);
        keyOrganizations = (organizations.data ?? []).map(({ id, name }) => ({ id, name }));
        activeOrganizationId = session.data?.session.activeOrganizationId ?? null;
      }
      [apiKeys, apiKeyScopes] = await Promise.all([listApiKeys(api), listApiKeyScopes(api)]);
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : i18n.t.apiKeys.loadFailed);
    }
  }
  async function createApiKey(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const name = newKeyName.trim();
    if (!name) return void toast.error(i18n.t.apiKeys.nameRequired);
    keyBusy = true;
    try {
      const created = await createAccountApiKey(api, {
        name,
        tier: newKeyTier,
        scopes: newKeyScopes.filter((id) => keyScopes.some((scope) => scope.id === id)),
      });
      createdKey = created.key;
      newKeyName = "";
      newKeyTier = "read";
      newKeyScopes = [];
      await loadApiKeys();
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : i18n.t.account.saveFailed);
    } finally {
      keyBusy = false;
    }
  }
  async function deleteApiKey(keyId: string): Promise<void> {
    keyBusy = true;
    try {
      await revokeApiKey(api, keyId);
      toast.success(i18n.t.apiKeys.revoked);
      await loadApiKeys();
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : i18n.t.apiKeys.revokeFailed);
    } finally {
      keyBusy = false;
    }
  }
  async function copyKey(): Promise<void> {
    if (createdKey) await navigator.clipboard.writeText(createdKey).catch(() => undefined);
    toast.success(i18n.t.apiKeys.copied);
  }

  $effect(() => {
    void loadSessions();
    void loadAccounts();
    void loadDeviceSessions();
    void loadApiKeys();
    void loadPasskeys();
  });
</script>

<div class="flex flex-col gap-6">
  {#if data.showImpersonationBanner}
    <ImpersonationBanner email={data.user.email} class="rounded-md" />
  {/if}
  <PageHeader title={i18n.t.account.title} />

  <div class="flex flex-col gap-6 lg:flex-row">
    <nav class="flex shrink-0 flex-wrap gap-1 lg:w-48 lg:flex-col">
      {#each navItems as key (key)}
        {@const icon = navIcon(key)}
        <Button
          variant="ghost"
          onclick={() => (section = key)}
          aria-current={section === key ? "page" : undefined}
          class="h-auto justify-start px-3 py-2 text-sm font-medium {section === key ? 'bg-muted' : 'text-muted-foreground'}"
        >
          {#if icon}<LabelIcon {icon} />{/if}{navLabel(key)}
        </Button>
      {/each}
    </nav>

    <div class="min-w-0 flex-1">
      {#if section === "profile"}
        <Card.Root>
          <Card.Header><Card.Title class="flex items-center gap-2"><LabelIcon icon={IdCardIcon} size="section" />{i18n.t.account.profile}</Card.Title></Card.Header>
          <Card.Content>
            <div class="mb-6 flex max-w-md items-center gap-4 border-b pb-6">
              <div data-testid="profile-image-preview">
                <UserAvatar user={{ ...data.user, image: profileImage }} class="size-20 shrink-0" />
              </div>
              <div class="min-w-0 flex-1 space-y-2">
                <Label for="profile-image">{i18n.t.account.profileImage}</Label>
                <p id="profile-image-hint" class="text-muted-foreground text-xs" data-testid="profile-image-hint">
                  {profileImageHint}
                </p>
                <!-- A plain input: shadcn's file Input adds `w-full`, which outweighs
                     `sr-only`, so the hidden input spans the viewport and the page
                     scrolls sideways. The button below opens it. -->
                <input
                  id="profile-image"
                  type="file"
                  accept={profileImageAccept}
                  class="sr-only"
                  aria-describedby="profile-image-hint"
                  disabled={profileImageBusy}
                  bind:this={profileImageInput}
                  onchange={uploadProfileImage}
                />
                <div class="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={profileImageBusy}
                    onclick={() => profileImageInput?.click()}
                  >
                    {profileImageBusy
                      ? i18n.t.account.profileImageUploading
                      : profileImage
                        ? i18n.t.account.profileImageReplace
                        : i18n.t.account.profileImageUpload}
                  </Button>
                  {#if profileImage}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={profileImageBusy}
                      onclick={removeProfileImage}
                    >
                      {i18n.t.account.profileImageRemove}
                    </Button>
                  {/if}
                </div>
              </div>
            </div>
            <form class="flex max-w-md flex-col gap-4" onsubmit={saveProfile}>
              <div class="flex flex-col gap-2">
                <Label for="name">{i18n.t.account.name}</Label>
                <Input id="name" bind:value={name} required />
              </div>
              {#if caps.username}
                <div class="flex flex-col gap-2">
                  <Label for="username">{i18n.t.account.username}</Label>
                  <Input id="username" bind:value={username} autocomplete="username" />
                </div>
              {/if}
              <div class="flex flex-col gap-2">
                <Label for="email">{i18n.t.account.email}</Label>
                <div class="flex items-center gap-2">
                  <Input id="email" type="email" bind:value={newEmail} required />
                  {#if caps.emailVerification}
                    <StatusChip kind={data.user.emailVerified ? "success" : "warning"} icon={data.user.emailVerified ? MailCheckIcon : MailWarningIcon}>
                      {data.user.emailVerified ? i18n.t.account.verified : i18n.t.account.unverified}
                    </StatusChip>
                  {/if}
                </div>
                <div class="flex flex-wrap gap-2">
                  {#if emailChanged}
                    <Button type="button" variant="outline" size="sm" class="w-fit" disabled={changingEmail} onclick={changeEmail}>
                      {changingEmail ? i18n.t.account.saving : i18n.t.account.changeEmail}
                    </Button>
                  {/if}
                  {#if caps.emailVerification && !data.user.emailVerified}
                    <Button type="button" variant="outline" size="sm" class="w-fit" disabled={verifying} onclick={resendVerification}>
                      {verifying ? i18n.t.auth.sending : i18n.t.auth.resendVerification}
                    </Button>
                  {/if}
                </div>
              </div>
              <div class="flex flex-col gap-2">
                <Label>{i18n.t.account.role}</Label>
                <div class="text-muted-foreground text-sm">{roleLabel(data.user.role ?? "user", i18n.t.users)}</div>
              </div>
              <Button type="submit" class="w-fit" disabled={savingProfile || !nameChanged}>{i18n.t.account.save}</Button>
            </form>
            {#if caps.phoneNumber}
              <div class="mt-6 flex max-w-md flex-col gap-2 border-t pt-6">
                <div class="flex items-center gap-2">
                  <Label for="phone">{i18n.t.account.phone}</Label>
                  {#if data.user.phoneNumberVerified}
                    <StatusChip kind="success" icon={CircleCheckIcon}>{i18n.t.account.verified}</StatusChip>
                  {/if}
                </div>
                <Input id="phone" type="tel" bind:value={phone} autocomplete="tel" />
                {#if phoneOtpSent}
                  <Input placeholder={i18n.t.account.phoneCode} bind:value={phoneCode} inputmode="numeric" autocomplete="one-time-code" />
                  <Button type="button" size="sm" class="w-fit" disabled={phoneBusy || !phoneCode} onclick={verifyPhone}>{i18n.t.account.phoneVerify}</Button>
                {:else}
                  <Button type="button" variant="outline" size="sm" class="w-fit" disabled={phoneBusy || !phone} onclick={sendPhoneOtp}>
                    {phoneBusy ? i18n.t.auth.sending : i18n.t.account.phoneSendCode}
                  </Button>
                {/if}
              </div>
            {/if}
            <div class="mt-6 max-w-md border-t pt-6">
              <AccountLanguage value={data.user.locale} />
            </div>
          </Card.Content>
        </Card.Root>
      {:else if section === "security"}
        <div class="flex flex-col gap-6">
          <Card.Root>
            <Card.Header><Card.Title class="flex items-center gap-2"><LabelIcon icon={RectangleEllipsisIcon} size="section" />{i18n.t.account.changePassword}</Card.Title></Card.Header>
            <Card.Content>
              <form class="flex max-w-md flex-col gap-4" onsubmit={changePassword}>
                <div class="flex flex-col gap-2">
                  <Label for="current">{i18n.t.account.currentPassword}</Label>
                  <Input id="current" type="password" bind:value={currentPassword} required autocomplete="current-password" />
                </div>
                <div class="flex flex-col gap-2">
                  <Label for="new">{i18n.t.account.newPassword}</Label>
                  <Input id="new" type="password" bind:value={newPassword} required autocomplete="new-password" />
                </div>
                <div class="flex flex-col gap-2">
                  <Label for="new-confirm">{i18n.t.account.confirmNewPassword}</Label>
                  <Input id="new-confirm" type="password" bind:value={confirmNewPassword} required autocomplete="new-password" />
                </div>
                <Button type="submit" class="w-fit" disabled={changing}>{changing ? i18n.t.account.updating : i18n.t.account.update}</Button>
              </form>
            </Card.Content>
          </Card.Root>

          {#if caps.twoFactor}
            <Card.Root>
              <Card.Header class="flex flex-row items-center justify-between gap-2">
                <div class="flex min-w-0 items-center gap-1">
                  <Card.Title class="flex items-center gap-2"><LabelIcon icon={ShieldCheckIcon} size="section" />{i18n.t.account.twoFactorTitle}</Card.Title>
                  <InfoHint label={i18n.t.account.twoFactorTitle} text={i18n.t.account.twoFactorDesc} />
                </div>
                <StatusChip kind={twoFaOn ? "success" : "idle"} icon={twoFaOn ? CircleCheckIcon : CircleMinusIcon}>{twoFaOn ? i18n.t.account.twoFactorOn : i18n.t.account.twoFactorOff}</StatusChip>
              </Card.Header>
              <Card.Content class="flex max-w-md flex-col gap-4">
                {#if twoFaOn}
                  <div class="flex flex-col gap-2">
                    <Label for="tf-off-pw">{i18n.t.account.password}</Label>
                    <Input id="tf-off-pw" type="password" bind:value={twoFaPassword} autocomplete="current-password" />
                  </div>
                  <div class="flex flex-wrap gap-2">
                    <Button disabled={twoFaBusy || !twoFaPassword} onclick={regenerateBackupCodes}>{i18n.t.account.regenerateBackupCodes}</Button>
                    <Button variant="destructive" disabled={twoFaBusy || !twoFaPassword} onclick={disable2fa}>{i18n.t.account.disable}</Button>
                  </div>
                  <p class="text-muted-foreground text-xs">{i18n.t.account.regenerateBackupCodesHint}</p>
                  {#if regenCodes}
                    <div class="flex flex-col gap-1">
                      <Label>{i18n.t.account.backupCodes}</Label>
                      <p class="text-muted-foreground text-xs">{i18n.t.account.backupCodesHint}</p>
                      <div class="bg-muted grid grid-cols-2 gap-1 rounded p-2 font-mono text-xs" data-testid="backup-codes">
                        {#each regenCodes as c (c)}<span>{c}</span>{/each}
                      </div>
                      <Button variant="outline" size="sm" class="w-fit" onclick={() => downloadBackupCodes(regenCodes!)}>{i18n.t.account.downloadBackupCodes}</Button>
                    </div>
                  {/if}
                {:else if setup}
                  <p class="text-muted-foreground text-sm">{i18n.t.account.scanHint}</p>
                  {#if qrDataUrl}
                    <img src={qrDataUrl} alt="TOTP QR code" width="176" height="176" class="rounded border" />
                  {/if}
                  <div class="flex flex-col gap-1">
                    <Label>{i18n.t.account.setupKey}</Label>
                    <code class="bg-muted overflow-x-auto rounded px-2 py-1 text-xs">{setup.totpURI}</code>
                  </div>
                  <div class="flex flex-col gap-1">
                    <Label>{i18n.t.account.backupCodes}</Label>
                    <p class="text-muted-foreground text-xs">{i18n.t.account.backupCodesHint}</p>
                    <div class="bg-muted grid grid-cols-2 gap-1 rounded p-2 font-mono text-xs" data-testid="backup-codes">
                      {#each setup.backupCodes as c (c)}<span>{c}</span>{/each}
                    </div>
                    <Button variant="outline" size="sm" class="w-fit" onclick={() => downloadBackupCodes(setup!.backupCodes)}>{i18n.t.account.downloadBackupCodes}</Button>
                  </div>
                  <div class="flex flex-col gap-2">
                    <Label for="tf-code">{i18n.t.account.code}</Label>
                    <Input id="tf-code" bind:value={twoFaCode} inputmode="numeric" autocomplete="one-time-code" />
                  </div>
                  <Button class="w-fit" disabled={twoFaBusy || !twoFaCode} onclick={verify2fa}>{i18n.t.account.verify}</Button>
                {:else}
                  <div class="flex flex-col gap-2">
                    <Label for="tf-on-pw">{i18n.t.account.password}</Label>
                    <Input id="tf-on-pw" type="password" bind:value={twoFaPassword} autocomplete="current-password" />
                  </div>
                  <Button class="w-fit" disabled={twoFaBusy || !twoFaPassword} onclick={enable2fa}>{i18n.t.account.enable}</Button>
                {/if}
              </Card.Content>
            </Card.Root>
          {/if}
          {#if caps.passkey}
            <Card.Root>
              <Card.Header>
                <div class="flex min-w-0 items-center gap-1">
                  <Card.Title class="flex items-center gap-2"><LabelIcon icon={FingerprintIcon} size="section" />{i18n.t.passkeys.title}</Card.Title>
                  <InfoHint label={i18n.t.passkeys.title} text={i18n.t.passkeys.subtitle} />
                </div>
              </Card.Header>
              <Card.Content class="flex flex-col gap-4">
                <form class="flex items-end gap-2" onsubmit={registerPasskey}>
                  <div class="flex flex-1 flex-col gap-2">
                    <Label for="passkey-name">{i18n.t.passkeys.name}</Label>
                    <Input id="passkey-name" bind:value={newPasskeyName} placeholder={i18n.t.passkeys.namePlaceholder} />
                  </div>
                  <Button type="submit" disabled={passkeyBusy}>{i18n.t.passkeys.add}</Button>
                </form>
                <DataTable
                  columns={passkeysColumns}
                  rows={passkeys}
                  getKey={(pk) => pk.id}
                  bind:sort={passkeysSort}
                  bind:page={passkeysPage}
                  perPage={PAGE_SIZE}
                  label={fmt(i18n.t.passkeys.total, { count: passkeys.length })}
                  empty={i18n.t.passkeys.empty}
                >
                  {#snippet row(pk)}
                    <Table.Cell class="font-medium">{pk.name || i18n.t.passkeys.untitled}</Table.Cell>
                    <Table.Cell class="text-muted-foreground">{formatDateTime(pk.createdAt)}</Table.Cell>
                    <Table.Cell>
                      <Button variant="ghost" size="sm" disabled={passkeyBusy} onclick={() => deletePasskey(pk.id)}>{i18n.t.passkeys.remove}</Button>
                    </Table.Cell>
                  {/snippet}
                </DataTable>
              </Card.Content>
            </Card.Root>
          {/if}
        </div>
      {:else if section === "connected"}
        <Card.Root>
          <Card.Header>
            <div class="flex min-w-0 items-center gap-1">
              <Card.Title class="flex items-center gap-2"><LabelIcon icon={Link2Icon} size="section" />{i18n.t.account.connectedTitle}</Card.Title>
              <InfoHint label={i18n.t.account.connectedTitle} text={i18n.t.account.connectedDesc} />
            </div>
          </Card.Header>
          <Card.Content class="flex flex-col gap-3">
            {#each caps.providers as provider (provider)}
              {@const isLinked = linkedProviders.has(provider)}
              <div class="flex items-center justify-between gap-4 rounded-md border p-3">
                <div class="flex items-center gap-2">
                  <span class="font-medium capitalize">{provider}</span>
                  <StatusChip kind={isLinked ? "success" : "idle"} icon={isLinked ? CircleCheckIcon : CircleMinusIcon}>{isLinked ? i18n.t.account.connected : i18n.t.account.notConnected}</StatusChip>
                </div>
                {#if isLinked}
                  <Button variant="outline" size="sm" onclick={() => disconnect(provider)}>{i18n.t.account.disconnect}</Button>
                {:else}
                  <Button size="sm" onclick={() => connect(provider)}>{i18n.t.account.connect}</Button>
                {/if}
              </div>
            {/each}
          </Card.Content>
        </Card.Root>
      {:else if section === "sessions"}
        {#if caps.multiSession && deviceSessions.filter((d) => d.user.id !== data.user.id).length}
          <Card.Root>
            <Card.Header><Card.Title class="flex items-center gap-2"><LabelIcon icon={UserRoundCheckIcon} size="section" />{i18n.t.sessions.accountsTitle}</Card.Title></Card.Header>
            <Card.Content class="flex flex-col gap-2">
              {#each deviceSessions.filter((d) => d.user.id !== data.user.id) as d (d.session.token)}
                <div class="flex items-center justify-between gap-4 rounded-md border p-3">
                  <div>
                    <div class="font-medium">{d.user.name}</div>
                    <div class="text-muted-foreground text-xs">{d.user.email}</div>
                  </div>
                  <Button variant="outline" size="sm" disabled={busy} onclick={() => switchAccount(d.session.token)}>{i18n.t.sessions.switchAccount}</Button>
                </div>
              {/each}
            </Card.Content>
          </Card.Root>
        {/if}
        <Card.Root>
          <Card.Header class="flex flex-row items-center justify-between gap-2">
            <Card.Title class="flex items-center gap-2"><LabelIcon icon={MonitorSmartphoneIcon} size="section" />{i18n.t.sessions.title}</Card.Title>
            <Button variant="outline" size="sm" disabled={busy || sessionsStale || sessionsTotal <= 1} onclick={signOutOthers}>{i18n.t.sessions.signOutOthers}</Button>
          </Card.Header>
          <Card.Content>
            {#if sessionsStale}
              <!-- The list is withheld by the server, so the card explains the rule and
                   offers the only thing that satisfies it. A toast would have scrolled
                   away and left an empty table behind it. -->
              <div class="flex flex-col items-start gap-3" data-testid="sessions-stale">
                <p class="text-muted-foreground text-sm">{i18n.t.sessions.staleTitle}</p>
                <p class="text-muted-foreground text-xs">{i18n.t.sessions.staleHint}</p>
                <Button variant="outline" size="sm" disabled={busy} onclick={signOutToRefresh} data-testid="sessions-stale-signin">
                  {i18n.t.sessions.staleAction}
                </Button>
              </div>
            {:else}
            <DataTable
              columns={sessionsColumns}
              rows={sessions}
              getKey={(s) => s.id}
              sort={sessionsSort}
              manualSort
              manualPagination
              bind:page={sessionsPage}
              perPage={PAGE_SIZE}
              total={sessionsPagerTotal}
              label={fmt(i18n.t.sessions.total, { count: sessionsTotal })}
              empty={i18n.t.sessions.empty}
              onChange={(state) => void loadSessions(state.page)}
            >
              {#snippet row(s)}
                <Table.Cell class="max-w-xs truncate" title={s.userAgent ?? ""}>{deviceLabel(s.userAgent) ?? s.userAgent ?? i18n.t.sessions.unknown}</Table.Cell>
                <Table.Cell class="text-muted-foreground">{s.ipAddress ?? "—"}</Table.Cell>
                <Table.Cell class="text-muted-foreground">{formatDateTime(s.createdAt)}</Table.Cell>
                <Table.Cell>{#if s.current}<StatusChip kind="info" icon={CircleDotIcon}>{i18n.t.sessions.current}</StatusChip>{/if}</Table.Cell>
                <Table.Cell>
                  <Button variant="ghost" size="sm" disabled={busy || s.current} onclick={() => revoke(s.id)}>{i18n.t.sessions.revoke}</Button>
                </Table.Cell>
              {/snippet}
            </DataTable>
            {/if}
          </Card.Content>
        </Card.Root>
      {:else if section === "apiKeys"}
        <Card.Root>
          <Card.Header>
            <div class="flex min-w-0 items-center gap-1">
              <Card.Title class="flex items-center gap-2"><LabelIcon icon={KeyRoundIcon} size="section" />{i18n.t.apiKeys.title}</Card.Title>
              <InfoHint label={i18n.t.apiKeys.title} text={i18n.t.apiKeys.subtitle} />
            </div>
          </Card.Header>
          <Card.Content class="flex flex-col gap-4">
            <form class="flex flex-col gap-4" onsubmit={createApiKey} data-testid="api-key-form">
              <div class="grid gap-4 sm:grid-cols-[minmax(0,1fr)_14rem]">
                <div class="flex min-w-0 flex-col gap-2">
                  <Label for="key-name">{i18n.t.apiKeys.name}</Label>
                  <Input id="key-name" bind:value={newKeyName} maxlength={32} required placeholder={i18n.t.apiKeys.namePlaceholder} />
                </div>
                <div class="flex min-w-0 flex-col gap-2">
                  <Label for="key-tier">{i18n.t.apiKeys.tier}</Label>
                  <Select.Root type="single" bind:value={newKeyTier}>
                    <Select.Trigger id="key-tier" class="w-full" data-testid="api-key-tier">{tierLabel(newKeyTier)}</Select.Trigger>
                    <Select.Content>
                      {#each keyTiers as tier (tier)}
                        <Select.Item value={tier} label={tierLabel(tier)}>{tierLabel(tier)}</Select.Item>
                      {/each}
                    </Select.Content>
                  </Select.Root>
                </div>
              </div>
              <p class="text-muted-foreground text-sm">{i18n.t.apiKeys.tierHints[newKeyTier]}</p>
              {#if newKeyOrganization !== null}
                <p class="text-muted-foreground text-sm" data-testid="api-key-organization">
                  {fmt(i18n.t.apiKeys.organizationHint, { organization: newKeyOrganization })}
                </p>
              {/if}
              {#if keyScopes.length > 0}
                <fieldset class="flex flex-col gap-2" data-testid="api-key-scopes">
                  <legend class="mb-2 text-sm font-medium">{i18n.t.apiKeys.scopes}</legend>
                  {#each keyScopes as scope (scope.id)}
                    <Label class="flex items-center gap-2 font-normal">
                      <Checkbox
                        checked={newKeyScopes.includes(scope.id)}
                        onCheckedChange={(checked) => toggleKeyScope(scope.id, checked === true)}
                        aria-label={scopeLabel(scope.id)}
                      />
                      <span class="min-w-0 break-words">{scopeLabel(scope.id)}</span>
                    </Label>
                  {/each}
                </fieldset>
              {/if}
              <div class="flex justify-end">
                <Button type="submit" disabled={keyBusy}>{i18n.t.apiKeys.create}</Button>
              </div>
            </form>
            <DataTable
              columns={apiKeysColumns}
              rows={apiKeys}
              getKey={(k) => k.id}
              bind:sort={apiKeysSort}
              bind:page={apiKeysPage}
              perPage={PAGE_SIZE}
              label={fmt(i18n.t.apiKeys.total, { count: apiKeys.length })}
              empty={i18n.t.apiKeys.empty}
            >
              {#snippet row(k)}
                <Table.Cell class="font-medium">{k.name || i18n.t.apiKeys.untitled}</Table.Cell>
                <Table.Cell class="text-muted-foreground font-mono text-xs">{k.start ? `${k.start}…` : "—"}</Table.Cell>
                <Table.Cell><Badge variant="secondary">{tierLabel(k.tier)}</Badge></Table.Cell>
                <Table.Cell class="text-muted-foreground">
                  {#if k.scopes.length === 0}
                    —
                  {:else}
                    <div class="flex flex-wrap gap-1">
                      {#each k.scopes as scope (scope)}<Badge variant="outline">{scopeLabel(scope)}</Badge>{/each}
                    </div>
                  {/if}
                </Table.Cell>
                {#if caps.organization}
                  <Table.Cell class="text-muted-foreground" data-testid="api-key-organization-cell" data-organization={k.organizationId ?? "any"}>{keyOrganizationLabel(k.organizationId)}</Table.Cell>
                {/if}
                <Table.Cell class="text-muted-foreground">{formatDateTime(k.createdAt)}</Table.Cell>
                <Table.Cell>
                  <Button variant="ghost" size="sm" disabled={keyBusy} onclick={() => deleteApiKey(k.id)}>{i18n.t.apiKeys.revoke}</Button>
                </Table.Cell>
              {/snippet}
            </DataTable>
          </Card.Content>
        </Card.Root>
        <Dialog.Root open={createdKey !== null} onOpenChange={(v) => { if (!v) createdKey = null; }}>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={KeyRound} /> {i18n.t.apiKeys.createdTitle}</Dialog.Title>
              <Dialog.Description>{i18n.t.apiKeys.createdDesc}</Dialog.Description>
            </Dialog.Header>
            <div class="bg-muted rounded-md p-3 font-mono text-sm break-all">{createdKey}</div>
            <Dialog.Footer>
              <Button variant="outline" onclick={copyKey}>{i18n.t.apiKeys.copy}</Button>
              <Button onclick={() => (createdKey = null)}>{i18n.t.apiKeys.done}</Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Root>
      {:else if section === "danger"}
        <Card.Root class="border-destructive/50">
          <Card.Header>
            <Card.Title class="text-status-danger flex items-center gap-2"><LabelIcon icon={TriangleAlertIcon} size="section" class="text-status-danger" />{i18n.t.account.dangerTitle}</Card.Title>
            <p class="text-muted-foreground mt-1 text-sm">{i18n.t.account.dangerDesc}</p>
          </Card.Header>
          <Card.Content>
            <Button variant="destructive" onclick={() => { deletePassword = ""; deleteOpen = true; }}>{i18n.t.account.deleteAccount}</Button>
          </Card.Content>
        </Card.Root>
      {:else if moduleSection}
        <moduleSection.component />
      {/if}
    </div>
  </div>
</div>

<Dialog.Root bind:open={deleteOpen}>
  <Dialog.Content>
    <Dialog.Header><Dialog.Title class="flex items-center gap-2"><PopupIcon icon={Trash2} /> {i18n.t.account.deleteAccount}</Dialog.Title></Dialog.Header>
    <p class="text-muted-foreground text-sm">{i18n.t.account.deleteAccountConfirm}</p>
    <div class="flex flex-col gap-2">
      <Label for="del-pw">{i18n.t.account.password}</Label>
      <Input id="del-pw" type="password" bind:value={deletePassword} autocomplete="current-password" />
    </div>
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (deleteOpen = false)}>{i18n.t.users.cancel}</Button>
      <Button variant="destructive" disabled={deleteBusy || !deletePassword} onclick={deleteAccount}>{i18n.t.account.deleteAccount}</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
