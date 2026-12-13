import { defaultNoticeSettings, noticeSettingsKey, parseNoticeSettings, type NoticeSettings } from "./notice-settings";

/**
 * This device's notice settings for one account, shared by the presenter and the settings tab.
 * Another tab of the same browser that changes them is heard through the `storage` event.
 */
export class NoticeSettingsStore {
  value = $state<NoticeSettings>(defaultNoticeSettings(false));

  constructor(private readonly userId: string, private readonly desktop: boolean) {
    this.value = this.read();
    if (typeof window !== "undefined") {
      window.addEventListener("storage", (event) => {
        if (event.key === noticeSettingsKey(this.userId)) this.value = this.read();
      });
    }
  }

  set(next: NoticeSettings): void {
    this.value = next;
    try {
      localStorage.setItem(noticeSettingsKey(this.userId), JSON.stringify(next));
    } catch {
      // A storage that refuses (private mode, quota) keeps the choice for this page only.
    }
  }

  private read(): NoticeSettings {
    try {
      return parseNoticeSettings(typeof localStorage === "undefined" ? null : localStorage.getItem(noticeSettingsKey(this.userId)), this.desktop);
    } catch {
      return defaultNoticeSettings(this.desktop);
    }
  }
}

const stores = new Map<string, NoticeSettingsStore>();

/** The one store for this account on this page. */
export function noticeSettingsFor(userId: string, desktop: boolean): NoticeSettingsStore {
  const key = `${userId}:${desktop}`;
  let store = stores.get(key);
  if (!store) {
    store = new NoticeSettingsStore(userId, desktop);
    stores.set(key, store);
  }
  return store;
}
