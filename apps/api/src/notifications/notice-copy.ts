/**
 * The words pdmux's notices are sent in, one object per language, nested like the web
 * app's catalog and using its terms (`apps/web/src/lib/i18n/catalogs/app`): a workflow,
 * a host and the run link read as `workflows.*`, `dash.hosts.*` and
 * `workflows.approval.openRun` do on the dashboard.
 *
 * Every notice carries every language (`localized`), and PodoKit's notifier picks one per
 * target: the target's Language setting, else the linked account's preferred language,
 * else the site's. English is also the base text, for a target with none of those.
 *
 * ⚠ ONLY THE SURROUNDING WORDS ARE TRANSLATED. A workflow's name, an approval's title and
 * options, a notify node's text, a host's or session's name are what a person typed, and
 * they go out as typed in every language. So each Korean sentence puts a fixed word
 * after a placeholder before any particle, and no particle has to agree with a name.
 *
 * Placeholders are `{name}`, as in the web catalog. `fill` replaces them in one pass, so
 * a name that itself contains braces is never read as a placeholder.
 */

const en = {
  link: { open: "Open in pdmux", run: "Open the run" },
  /** The sentence that ends a message cut to the notifier's limit (`fitMessage`). */
  cut: { withLink: "Cut short here. The rest is behind the link.", bare: "Cut short here." },
  workflow: {
    defaultName: "A workflow",
    run: {
      started: { title: "{workflow}: started", message: "A run of {workflow} started." },
      succeeded: { title: "{workflow}: succeeded", message: "A run of {workflow} succeeded." },
      failed: { title: "{workflow}: failed", message: "A run of {workflow} failed." },
      cancelled: { title: "{workflow}: cancelled", message: "A run of {workflow} was cancelled." },
      needsAttention: { title: "{workflow}: needs attention", message: "A run of {workflow} stopped and needs attention." },
      handedOver: { title: "{workflow}: handed over to a person", message: "A run of {workflow} handed its work over to a person. Its page says what to do next." },
      groupWaiting: { title: "{workflow}: still waiting", message: "A run of {workflow} has waited {waited} for the lock group {group}. Its page shows which run is ahead." },
      notGivenBack: { title: "{workflow} could not return an issue", message: "Open the run of {workflow} and check the issue’s stage and assignee before trying again." },
      code: "Code: {code}.",
      paused: "The workflow was paused: no new run starts until a person turns it on. Its page says why.",
    },
    step: {
      failed: { title: "{workflow}: step {step} failed", message: "The step {step} ({type}) of {workflow} failed." },
    },
    approval: {
      requested: {
        title: "{workflow}: {title}",
        message: "{workflow} is waiting for an answer: {options}.",
        messageOpen: "{workflow} is waiting for an answer. Open the run to answer it.",
      },
      reminder: {
        title: "Reminder {n} of {of}: {workflow}: {title}",
        message: "{workflow} has waited {waited} for an answer: {options}.",
        messageOpen: "{workflow} has waited {waited} for an answer. Open the run to answer it.",
      },
      question: {
        title: "{workflow}: the coding CLI asks a person",
        message: "A run of {workflow} waits for an answer to the coding CLI's question in its session. Answer it there and the run goes on.",
      },
      defaultTitle: "Approval",
      start: { title: "Start this run?", approve: "Start", reject: "Do not start" },
      decided: { title: "{workflow}: {person} chose {option}", message: "{person} chose {option} for {workflow}." },
      chose: "Chose {option}",
      ended: "This approval has already ended",
      timedOut: "Nobody answered within this approval's time limit, so it takes no answer now",
      answered: "{person} already answered {option}",
      notAnOption: "That is not one of this approval's answers",
      onPage: "Answers that grant a permission are chosen on the run's page: {options}.",
      onPageOnly: "This answer grants a permission, so it is chosen on the run's page",
    },
  },
  session: {
    restarted: {
      title: "Session {session} restarted on {host}",
      message: "The session {session} on {host} was started again. Programs that ran in it have ended.",
    },
    waiting: {
      title: "{session} on {host} is waiting for you",
      message: "{program} in the session {session} on {host} asked a question and is waiting for an answer.",
      messageAnyProgram: "A program in the session {session} on {host} asked a question and is waiting for an answer.",
    },
    finished: {
      title: "{session} on {host} finished",
      message: "{program} in the session {session} on {host} finished its work.",
      messageAnyProgram: "The program in the session {session} on {host} finished its work.",
    },
    notification: {
      bell: "A program in the session {session} on {host} rang the bell.",
      message: "A program in the session {session} on {host} sent a notification.",
      bellEnded: "A program in a session on {host} that has since ended rang the bell.",
      messageEnded: "A program in a session on {host} that has since ended sent a notification.",
    },
  },
  usage: {
    threshold: {
      title: "{agent} on {host} has used {percent}% of its {window} limit",
      message: "{agent} on {host} has used {percent}% of its {window} window (alert at {threshold}%).",
      resets: "It resets in {duration}.",
      resetsSoon: "It resets within a minute.",
    },
    duration: { days: "{days} d {hours} h", hours: "{hours} h {minutes} min", minutes: "{minutes} min" },
  },
  host: {
    offline: { title: "{host} is offline", message: "{host} has not reported for {minutes} min." },
  },
  note: {
    waiting: {
      title: "A note waits in {session} on {host}",
      titleMany: "{count} notes wait in {session} on {host}",
      message: "The session {session} on {host} has an unread note. From: {sender}. It may stay unread until somebody types there.",
      messageMany: "The session {session} on {host} has {count} unread notes from other sessions or runs. The newest is from: {sender}. They may stay unread until somebody types there.",
    },
  },
  claim: {
    overlap: {
      title: "{repo}: overlapping claims",
      message: "Two sessions claimed overlapping paths in {repo}: {first} and {second}. Overlapping: {pairs}. A claim is only a signal; nothing was stopped.",
    },
    side: "{session} on {host}",
    sideIssue: "{session} on {host} ({issue})",
    more: "and more",
  },
};

/** Every language has every key: a missing or extra one is a type error. */
export type NoticeCopy = typeof en;

const ko: NoticeCopy = {
  link: { open: "pdmux 에서 열기", run: "실행 열기" },
  cut: { withLink: "여기서 잘렸습니다. 나머지는 아래 링크에서 볼 수 있습니다.", bare: "여기서 잘렸습니다." },
  workflow: {
    defaultName: "이름 미상",
    run: {
      started: { title: "{workflow}: 시작", message: "{workflow} 워크플로의 실행이 시작됐습니다." },
      succeeded: { title: "{workflow}: 성공", message: "{workflow} 워크플로의 실행이 성공했습니다." },
      failed: { title: "{workflow}: 실패", message: "{workflow} 워크플로의 실행이 실패했습니다." },
      cancelled: { title: "{workflow}: 취소됨", message: "{workflow} 워크플로의 실행이 취소됐습니다." },
      needsAttention: { title: "{workflow}: 확인 필요", message: "{workflow} 워크플로의 실행이 멈춰 확인이 필요합니다." },
      handedOver: { title: "{workflow}: 사람에게 넘김", message: "{workflow} 워크플로의 실행이 일을 사람에게 넘겼습니다. 다음에 할 일은 실행 화면에 있습니다." },
      groupWaiting: { title: "{workflow}: 계속 기다리는 중", message: "{workflow} 워크플로의 실행이 잠금 그룹 {group} 차례를 {waited} 동안 기다리고 있습니다. 앞에 있는 실행은 실행 화면에 있습니다." },
      notGivenBack: { title: "{workflow} 워크플로가 이슈를 되돌리지 못했습니다", message: "{workflow} 실행을 열어 이슈의 단계와 담당자를 확인한 뒤 다시 시도하세요." },
      code: "코드: {code}.",
      paused: "워크플로를 멈췄습니다. 사람이 다시 켤 때까지 새 실행을 시작하지 않습니다. 이유는 워크플로 화면에 있습니다.",
    },
    step: {
      failed: { title: "{workflow}: {step} 단계 실패", message: "{workflow} 워크플로의 {step} 단계({type})가 실패했습니다." },
    },
    approval: {
      requested: {
        title: "{workflow}: {title}",
        message: "{workflow} 워크플로가 답을 기다립니다: {options}.",
        messageOpen: "{workflow} 워크플로가 답을 기다립니다. 실행을 열어 답하세요.",
      },
      reminder: {
        title: "다시 알림({of}번 가운데 {n}번째): {workflow}: {title}",
        message: "{workflow} 워크플로가 {waited} 동안 답을 기다렸습니다: {options}.",
        messageOpen: "{workflow} 워크플로가 {waited} 동안 답을 기다렸습니다. 실행을 열어 답하세요.",
      },
      question: {
        title: "{workflow}: 코딩 CLI 가 사람에게 묻습니다",
        message: "{workflow} 워크플로의 실행이 세션에서 코딩 CLI 의 질문에 대한 답을 기다립니다. 세션에서 답하면 실행이 이어집니다.",
      },
      defaultTitle: "승인",
      start: { title: "이 실행을 시작할까요?", approve: "시작", reject: "시작하지 않음" },
      decided: {
        title: "{workflow}: {person} 님이 「{option}」(으)로 답함",
        message: "{person} 님이 {workflow} 워크플로의 승인에 「{option}」(으)로 답했습니다.",
      },
      chose: "「{option}」(으)로 답했습니다.",
      ended: "이미 끝난 승인입니다.",
      timedOut: "정한 시간 안에 아무도 답하지 않아서 이제는 답할 수 없습니다.",
      answered: "{person} 님이 이미 「{option}」(으)로 답했습니다.",
      notAnOption: "이 승인의 답이 아닙니다.",
      onPage: "권한을 주는 답은 실행 페이지에서 고릅니다: {options}.",
      onPageOnly: "이 답은 권한을 주므로 실행 페이지에서 고릅니다.",
    },
  },
  session: {
    restarted: {
      title: "{host} 호스트의 {session} 세션이 다시 시작됨",
      message: "{host} 호스트의 {session} 세션이 다시 시작됐습니다. 그 안에서 실행되던 프로그램은 종료됐습니다.",
    },
    waiting: {
      title: "{host} 호스트의 {session} 세션이 답을 기다립니다",
      message: "{host} 호스트의 {session} 세션에서 {program} 프로그램이 질문하고 답을 기다립니다.",
      messageAnyProgram: "{host} 호스트의 {session} 세션에서 프로그램이 질문하고 답을 기다립니다.",
    },
    finished: {
      title: "{host} 호스트의 {session} 세션 작업이 끝남",
      message: "{host} 호스트의 {session} 세션에서 {program} 프로그램이 작업을 끝냈습니다.",
      messageAnyProgram: "{host} 호스트의 {session} 세션에서 프로그램이 작업을 끝냈습니다.",
    },
    notification: {
      bell: "{host} 호스트의 {session} 세션에서 프로그램이 벨을 울렸습니다.",
      message: "{host} 호스트의 {session} 세션에서 프로그램이 알림을 보냈습니다.",
      bellEnded: "{host} 호스트의 이미 끝난 세션에서 프로그램이 벨을 울렸습니다.",
      messageEnded: "{host} 호스트의 이미 끝난 세션에서 프로그램이 알림을 보냈습니다.",
    },
  },
  usage: {
    threshold: {
      title: "{host} 호스트의 {agent}: {window} 한도의 {percent}% 사용",
      message: "{host} 호스트의 {agent} 사용량이 {window} 한도의 {percent}% 에 이르렀습니다(알림 기준 {threshold}%).",
      resets: "{duration} 뒤 초기화됩니다.",
      resetsSoon: "1분 안에 초기화됩니다.",
    },
    duration: { days: "{days}일 {hours}시간", hours: "{hours}시간 {minutes}분", minutes: "{minutes}분" },
  },
  host: {
    offline: { title: "{host} 호스트 오프라인", message: "{host} 호스트가 {minutes}분 동안 보고하지 않았습니다." },
  },
  note: {
    waiting: {
      title: "{host} 호스트의 {session} 세션에 쪽지가 기다립니다",
      titleMany: "{host} 호스트의 {session} 세션에 쪽지 {count}개가 기다립니다",
      message: "{host} 호스트의 {session} 세션에 읽지 않은 쪽지가 있습니다. 보낸 쪽: {sender}. 누군가 그 세션에 입력할 때까지 읽지 않을 수 있습니다.",
      messageMany: "{host} 호스트의 {session} 세션에 다른 세션이나 실행이 보낸 읽지 않은 쪽지가 {count}개 있습니다. 가장 새 쪽지를 보낸 쪽: {sender}. 누군가 그 세션에 입력할 때까지 읽지 않을 수 있습니다.",
    },
  },
  claim: {
    overlap: {
      title: "{repo}: 맡은 작업이 겹침",
      message: "{repo} 저장소에서 두 세션이 맡은 경로가 겹칩니다: {first}, {second}. 겹치는 경로: {pairs}. 알리기만 하고 아무것도 막지 않았습니다.",
    },
    side: "{host} 호스트의 {session} 세션",
    sideIssue: "{host} 호스트의 {session} 세션({issue})",
    more: "그 밖에 더 있음",
  },
};

export const NOTICE_LOCALES = ["en", "ko"] as const;
export type NoticeLocale = (typeof NOTICE_LOCALES)[number];
export const NOTICE_COPY: Readonly<Record<NoticeLocale, NoticeCopy>> = { en, ko };

export type NoticeParams = Readonly<Record<string, string | number>>;
export interface NoticeText {
  title: string;
  message: string;
}
/** A notice's words: English as the base `title`/`message`, and every language in `localized`. */
export interface LocalizedNotice extends NoticeText {
  localized: Record<NoticeLocale, NoticeText>;
}

/** `template` with each `{name}` in `params` replaced, in one pass; unknown names stay. */
export function fill(template: string, params: NoticeParams): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (Object.hasOwn(params, name) ? String(params[name]) : match));
}

/** The notice in every language; `build` picks and fills the words of one. */
export function noticeText(build: (copy: NoticeCopy, locale: NoticeLocale) => NoticeText): LocalizedNotice {
  const localized = Object.fromEntries(NOTICE_LOCALES.map((locale) => [locale, build(NOTICE_COPY[locale], locale)])) as Record<NoticeLocale, NoticeText>;
  return { ...localized.en, localized };
}

/** One string in every language, for an action button's `labels`. */
export function noticeLabels(pick: (copy: NoticeCopy, locale: NoticeLocale) => string): Record<NoticeLocale, string> {
  return Object.fromEntries(NOTICE_LOCALES.map((locale) => [locale, pick(NOTICE_COPY[locale], locale)])) as Record<NoticeLocale, string>;
}

/** The language pdmux has for a language tag ("ko-KR" is Korean), English otherwise. */
export function noticeLocale(tag: string | null | undefined): NoticeLocale {
  const language = tag?.trim().toLowerCase().split("-")[0];
  return NOTICE_LOCALES.find((locale) => locale === language) ?? "en";
}

/**
 * When something happens, as a span from now ("in 2 h 15 min"): a notice has no time
 * zone for its reader, so it never names a clock time.
 */
export function resetsIn(ms: number, copy: NoticeCopy): string {
  if (ms < 60_000) return copy.usage.threshold.resetsSoon;
  return fill(copy.usage.threshold.resets, { duration: minutesText(Math.ceil(ms / 60_000), copy) });
}

/** A span such as "2 h 15 min", rounded down to the minute, never below one minute. */
export function durationText(ms: number, copy: NoticeCopy): string {
  return minutesText(Math.max(1, Math.floor(ms / 60_000)), copy);
}

function minutesText(totalMinutes: number, copy: NoticeCopy): string {
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return fill(copy.usage.duration.days, { days, hours });
  if (hours > 0) return fill(copy.usage.duration.hours, { hours, minutes });
  return fill(copy.usage.duration.minutes, { minutes });
}
