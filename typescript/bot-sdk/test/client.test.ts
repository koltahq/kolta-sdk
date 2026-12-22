import { describe, expect, it } from "vitest";
import { botApiFixtures, hireFixture, hireTokenFixture } from "@koltahq/contract/fixtures";
import { InvalidBodyError, KoltaApiError, KoltaClient, progress, say } from "../src/index.js";
import { BOT_ID, FakeClock, fakeKolta, json, KOLTA_URL } from "./fake-kolta.js";

async function setup(url = KOLTA_URL) {
  const clock = new FakeClock();
  // The client only sleeps: let every sleep pass at once, and keep what was asked.
  clock.auto = true;
  const kolta = await fakeKolta(clock);
  const client = new KoltaClient({ botId: BOT_ID, key: kolta.botKey.privateJwk, url, fetch: kolta.fetch, clock });
  return { clock, kolta, client };
}

const hireId = hireFixture.id;
const eventIds = (body: Uint8Array) => (JSON.parse(new TextDecoder().decode(body)) as { events: Array<{ id?: string }> }).events.map((e) => e.id);

describe("KoltaClient", () => {
  it("signs every call so that Kolta's check passes, and reads every answer", async () => {
    const { kolta, client } = await setup();
    expect(await client.postEvents(hireId, [progress("Đang xem lịch")])).toEqual({ accepted: 1 });
    expect(
      await client.proposeAction(hireId, { idempotencyKey: "invite-an", action: "send_invite", params: { to: ["an@example.com"] }, note: "An rảnh sáng thứ Năm." }),
    ).toEqual(botApiFixtures.actionResponseAsk);
    expect(await client.actionResult("act_01JE7QA1B2C3D4E5F6G7H8J9K0", { status: "done", summary: "Đã gửi." })).toEqual({ ok: true });
    expect(await client.getHire(hireId)).toEqual(hireFixture);
    expect((await client.listHires({ status: "active" })).next_cursor).toBe("page2");
    expect(await client.hireToken(hireId)).toEqual(hireTokenFixture);
    expect(await client.uploadFile(hireId, { name: "báo cáo.pdf", mime: "application/pdf", body: new Uint8Array([1, 2, 3]) })).toEqual(botApiFixtures.fileUploaded);
    expect(await (await client.downloadFile("file_01JE7QG4H6K8M0P2R4T6V8X0Z2")).text()).toBe("file bytes");
    expect(await client.me()).toEqual(botApiFixtures.me);

    expect(kolta.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST /bot/v1/hires/${hireId}/events`,
      `POST /bot/v1/hires/${hireId}/actions`,
      "POST /bot/v1/actions/act_01JE7QA1B2C3D4E5F6G7H8J9K0/result",
      `GET /bot/v1/hires/${hireId}`,
      "GET /bot/v1/hires?status=active",
      `POST /bot/v1/hires/${hireId}/token`,
      `POST /bot/v1/hires/${hireId}/files`,
      "GET /bot/v1/files/file_01JE7QG4H6K8M0P2R4T6V8X0Z2",
      "GET /bot/v1/me",
    ]);
    for (const call of kolta.calls) expect(call.check).toMatchObject({ ok: true, botId: BOT_ID, kid: kolta.botKey.kid });
    const upload = kolta.calls[6];
    expect(upload?.headers.get("Kolta-File-Name")).toBe("b%C3%A1o%20c%C3%A1o.pdf");
    expect(upload?.headers.get("Content-Type")).toBe("application/pdf");
    expect([...(upload?.body ?? [])]).toEqual([1, 2, 3]);
  });

  it("signs the path as sent when Kolta's URL has a path", async () => {
    const { kolta, client } = await setup(`${KOLTA_URL}/kolta/`);
    await client.me();
    expect(kolta.calls[0]).toMatchObject({ path: "/kolta/bot/v1/me", check: { ok: true } });
  });

  it("retries a 500 and a network error, sending the same event ids with fresh request ids", async () => {
    const { kolta, client } = await setup();
    kolta.queued.push(json({ error: "internal" }, 500), "network");
    expect(await client.postEvents(hireId, [say("một"), say("hai", { id: "mine" })])).toEqual({ accepted: 2 });
    expect(kolta.calls).toHaveLength(3);
    const [first, ...rest] = kolta.calls.map((c) => eventIds(c.body));
    expect(first?.[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(first?.[1]).toBe("mine");
    for (const ids of rest) expect(ids).toEqual(first);
    expect(new Set(kolta.calls.map((c) => c.headers.get("Kolta-Request-Id"))).size).toBe(3);
  });

  it("does not retry a 422, and says what Kolta said", async () => {
    const { kolta, client } = await setup();
    kolta.queued.push(json({ error: "invalid_body", message: "title is required", at: "/events/0/cards/0/title" }, 422));
    const error = await client.postEvents(hireId, [say("x")]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KoltaApiError);
    expect(error).toMatchObject({ status: 422, code: "invalid_body", at: "/events/0/cards/0/title" });
    expect((error as Error).message).toBe(`POST /hires/${hireId}/events answered 422 invalid_body: title is required (at /events/0/cards/0/title)`);
    expect(kolta.calls).toHaveLength(1);
  });

  it("waits out a 429's Retry-After", async () => {
    const { kolta, client, clock } = await setup();
    kolta.queued.push(json({ error: "too_fast" }, 429, { "Retry-After": "7" }));
    expect(await client.getHire(hireId)).toEqual(hireFixture);
    expect(clock.delays).toEqual([7000]);
    expect(kolta.calls).toHaveLength(2);
  });

  it("gives a Retry-After over a minute back to the caller instead of waiting", async () => {
    const { kolta, client, clock } = await setup();
    kolta.queued.push(json({ error: "too_fast" }, 429, { "Retry-After": "120" }));
    await expect(client.me()).rejects.toMatchObject({ status: 429, code: "too_fast", retryAfterMs: 120_000 });
    expect(clock.delays).toEqual([]);
  });

  it("stops after 4 attempts", async () => {
    const { kolta, client } = await setup();
    for (let i = 0; i < 5; i += 1) kolta.queued.push(json({ error: "unavailable" }, 503));
    await expect(client.me()).rejects.toMatchObject({ status: 503, code: "unavailable" });
    expect(kolta.calls).toHaveLength(4);
  });

  it("does not retry an upload, which is not safe to repeat", async () => {
    const { kolta, client } = await setup();
    kolta.queued.push(json({ error: "internal" }, 500));
    await expect(client.uploadFile(hireId, { name: "a.txt", mime: "text/plain", body: "a" })).rejects.toMatchObject({ status: 500 });
    expect(kolta.calls).toHaveLength(1);
  });

  it("walks every page of hires", async () => {
    const { kolta, client } = await setup();
    const ids: string[] = [];
    for await (const hire of client.allHires({ status: "active" })) ids.push(hire.id);
    expect(ids).toEqual([hireId, "hire_01JDZK4R7W2M5Q8T3V6X9B1C4F"]);
    expect(kolta.calls.map((c) => c.path)).toEqual(["/bot/v1/hires?status=active", "/bot/v1/hires?status=active&cursor=page2"]);
  });

  it("development mode: refuses an invalid event before sending, naming the field", async () => {
    const { kolta, client } = await setup();
    const error = await client.postEvents(hireId, [progress("")]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidBodyError);
    expect((error as Error).message).toBe("POST /hires/{hire_id}/events would be refused by Kolta (422): /events/0/text must NOT have fewer than 1 characters");
    expect(kolta.calls).toHaveLength(0);
  });
});
