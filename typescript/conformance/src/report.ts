// What a run found, and how it reads in the terminal. Every human string is
// carried in both languages so the JSON report serves either reader.

export interface Msg {
  vi: string;
  en: string;
}

export type Lang = keyof Msg;

export function t(vi: string, en: string): Msg {
  return { vi, en };
}

/** Text that reads the same in both languages: a pointer, a status line, a body. */
export function same(text: string): Msg {
  return { vi: text, en: text };
}

/** A sentence of protocol/v1.md, quoted as it is written there. */
export interface Rule {
  section: string;
  text: string;
}

export interface Failure {
  sent: Msg;
  received: Msg;
  rule: Rule;
  /** Pointers into what came back, or other specifics. */
  details: Msg[];
}

export type Status = "pass" | "fail" | "skipped";

export interface CheckResult {
  id: string;
  /** Section of the protocol the check is about. */
  section: string;
  required: boolean;
  title: Msg;
  status: Status;
  /** Why it was skipped, or what a pass could not see. */
  note?: Msg;
  /** Wrong but not failing: a different error code, a missing event id. */
  warnings: Msg[];
  failures: Failure[];
  durationMs: number;
}

export interface Report {
  protocol: "kolta.bot/v1";
  /** From the Manifest; null when it has none. */
  bot: { id: string; version: string } | null;
  botUrl: string;
  koltaUrl: string;
  startedAt: string;
  durationMs: number;
  results: CheckResult[];
  /** No required check failed, and the kit itself did not fail. */
  ok: boolean;
  /** Failures inside the kit itself: a bug of the kit, not of the bot. */
  kitErrors: string[];
}

const WORDS = {
  pass: t("đạt", "pass"),
  fail: t("KHÔNG ĐẠT", "FAIL"),
  skipped: t("bỏ qua", "skipped"),
  required: t("bắt buộc", "required"),
  optional: t("tuỳ chọn", "optional"),
  sent: t("Đã gửi", "Sent"),
  received: t("Nhận được", "Got"),
  breaks: t("Vi phạm", "Breaks"),
  warning: t("Cảnh báo", "Warning"),
  note: t("Ghi chú", "Note"),
} satisfies Record<string, Msg>;

/** The report as the terminal shows it: one line per check, then what went wrong under each failure. */
export function formatReport(report: Report, lang: Lang): string {
  const w = (m: Msg) => m[lang];
  const lines: string[] = [];
  const bot = report.bot ? `${report.bot.id} ${report.bot.version}` : "?";
  lines.push(lang === "vi" ? `Bot ${bot} tại ${report.botUrl}` : `Bot ${bot} at ${report.botUrl}`, "");
  const statusWidth = Math.max(...Object.values(WORDS).slice(0, 3).map((m) => m[lang].length));
  const idWidth = Math.max(...report.results.map((r) => r.id.length));
  for (const r of report.results) {
    const kind = w(r.required ? WORDS.required : WORDS.optional);
    lines.push(`${w(WORDS[r.status]).padEnd(statusWidth)}  ${r.id.padEnd(idWidth)}  ${r.section.padEnd(5)} ${kind.padEnd(9)} ${w(r.title)}`);
    const indent = "      ";
    for (const f of r.failures) {
      lines.push(`${indent}${w(WORDS.sent)}: ${w(f.sent)}`);
      lines.push(`${indent}${w(WORDS.received)}: ${w(f.received)}`);
      for (const d of f.details) lines.push(`${indent}  - ${w(d)}`);
      lines.push(`${indent}${w(WORDS.breaks)} ${f.rule.section}: "${f.rule.text}"`);
    }
    for (const warning of r.warnings) lines.push(`${indent}${w(WORDS.warning)}: ${w(warning)}`);
    if (r.note) lines.push(`${indent}${w(WORDS.note)}: ${w(r.note)}`);
  }
  const count = (status: Status) => report.results.filter((r) => r.status === status).length;
  const failedRequired = report.results.filter((r) => r.status === "fail" && r.required).length;
  lines.push("");
  lines.push(
    lang === "vi"
      ? `Tổng: ${count("pass")} đạt, ${count("fail")} không đạt (${failedRequired} bắt buộc), ${count("skipped")} bỏ qua, trong ${(report.durationMs / 1000).toFixed(1)} s.`
      : `Total: ${count("pass")} passed, ${count("fail")} failed (${failedRequired} required), ${count("skipped")} skipped, in ${(report.durationMs / 1000).toFixed(1)} s.`,
  );
  let verdict = report.ok
    ? t("Mọi kiểm tra bắt buộc đều đạt.", "Every required check passed.")
    : t("Có kiểm tra bắt buộc không đạt: sửa bot trước khi nộp Manifest.", "A required check failed: fix the bot before submitting the Manifest.");
  if (report.kitErrors.length > 0 && failedRequired === 0) {
    verdict = t("Chính bộ kiểm tra gặp lỗi, nên lần chạy này không chứng minh được gì: xem lỗi bên dưới.", "The kit itself failed, so this run proves nothing: see the errors below.");
  }
  lines.push(w(verdict));
  for (const error of report.kitErrors) {
    lines.push(w(t(`Lỗi của chính bộ kiểm tra (không phải của bot): ${error}`, `Error inside the kit itself (not the bot's): ${error}`)));
  }
  return `${lines.join("\n")}\n`;
}
