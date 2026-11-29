import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/*
 * Abschluss eines Angebots über die REST-API (Fork DohmeyerSystems): festschreiben, PDF, Antwort des Kunden und
 * Rechnungsentwurf daraus, mit denselben Funktionen wie die Knöpfe in Haben.
 */
describe.skipIf(!testDatabaseUrl)("REST-API: Angebote abschließen (Postgres)", () => {
  let api: typeof import("./index.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date());

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber')`;
    api = await import("./index.ts");
    mcp = await import("../mcp/index.ts");
    mcpServer = await import("../mcp/server.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    mcpServer.resetRateLimitForTests();
    await leeren(sql)`truncate mcp_calls, mcp_tokens, quote_lines, quotes, quote_number_counters, journal_lines, journal_entries,
      invoice_lines, invoice_taxes, invoices, invoice_number_counters, contact_versions, contacts, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, ust_id, bundesland, iban, bic, bank)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'DE123456789', 'BY',
              'DE89370400440532013000', 'COBADEFFXXX', 'Commerzbank')`;
  });

  type Scope = import("../mcp/index.ts").TokenScope;
  type Json = Record<string, unknown> & { error?: { code: string; message: string; existingId?: string } };

  async function token(scopes: Scope[]) {
    await mcp.setMcpEnabled(actor, true);
    return (await mcp.createMcpToken({ name: "Website", days: 30, scopes }, new Date(), actor)).token;
  }

  function request(tokenValue: string, method: string, path: string, body?: unknown) {
    return api.handleApiRequest(
      new Request(`http://localhost:3000/api/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${tokenValue}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  }

  async function call(tokenValue: string, method: string, path: string, body?: unknown) {
    const response = await request(tokenValue, method, path, body);
    const text = await response.text();
    return { status: response.status, json: text ? (JSON.parse(text) as Json) : null };
  }

  const kunde = { name: "Projektkunde Max Muster", strasse: "Lindenweg 3", plz: "10115", ort: "Berlin", email: "max@example.com" };
  const SCOPES: Scope[] = ["kontakte:schreiben", "angebote:festschreiben", "rechnungen:festschreiben"];

  /** Angebotsentwurf über die API, wie ihn die Website anlegt */
  async function entwurf(t: string) {
    const contact = (await call(t, "POST", "/kontakte", kunde)).json!;
    const created = await call(t, "POST", "/angebote", {
      contactId: contact.id,
      issueDate: today,
      lines: [{ description: "Webentwicklung Shop", quantity: 1000, unit: "Psch.", unitPrice: 150_000, taxRate: 1900 }],
    });
    expect(created.status).toBe(201);
    return created.json!.id as string;
  }

  async function festgeschrieben(t: string) {
    const id = await entwurf(t);
    expect((await call(t, "POST", `/angebote/${id}/festschreiben`)).status).toBe(200);
    return id;
  }

  describe("POST /angebote/{id}/festschreiben", () => {
    it("schreibt fest wie der Knopf in Haben: Nummer, PDF, Sperre; das Token steht im Audit-Log", async () => {
      const t = await token(SCOPES);
      const id = await entwurf(t);
      const response = await call(t, "POST", `/angebote/${id}/festschreiben`);
      expect(response.status).toBe(200);
      expect(response.json).toMatchObject({ id, status: "final", listStatus: "offen", gross: 178_500 });
      expect(response.json!.number).toEqual(expect.any(String));
      expect(response.json!.lockedAt).toEqual(expect.any(String));
      const [audit] = await sql`select actor from audit_log where table_name = 'quotes' and row_id = ${id} order by id desc limit 1`;
      expect(audit!.actor).toMatch(/^api:.+:Website$/);
    });

    it("schreibt nie zweimal fest: auch gleichzeitige Aufrufe ziehen genau eine Nummer", async () => {
      const t = await token(SCOPES);
      const id = await entwurf(t);
      const results = await Promise.all([1, 2, 3].map(() => call(t, "POST", `/angebote/${id}/festschreiben`)));
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      expect(await sql`select last from quote_number_counters`).toEqual([{ last: 1 }]);
    });

    it("nennt mit 422, was fehlt, und lässt den Entwurf stehen", async () => {
      const t = await token(SCOPES);
      const id = await entwurf(t);
      await sql`update company set steuernummer = '', ust_id = '' where id = 1`;
      const response = await call(t, "POST", `/angebote/${id}/festschreiben`);
      expect(response.status).toBe(422);
      expect(response.json!.error!.message).toMatch(/Noch nicht bereit/);
      expect(await sql`select status, number from quotes where id = ${id}`).toEqual([{ status: "draft", number: null }]);
    });

    it("verlangt angebote:festschreiben; angebote:entwuerfe reicht nicht", async () => {
      const entwuerfe = await token(["kontakte:schreiben", "angebote:entwuerfe"]);
      const id = await entwurf(entwuerfe);
      const denied = await call(entwuerfe, "POST", `/angebote/${id}/festschreiben`);
      expect(denied.status).toBe(403);
      expect(denied.json!.error!.message).toMatch(/angebote:festschreiben/);
    });

    it("unbekanntes Angebot 404", async () => {
      const t = await token(SCOPES);
      expect((await call(t, "POST", "/angebote/00000000-0000-4000-8000-000000000000/festschreiben")).status).toBe(404);
    });
  });

  describe("GET /angebote/{id}/pdf", () => {
    it("liefert das gespeicherte PDF erst nach dem Festschreiben", async () => {
      const t = await token(SCOPES);
      const id = await entwurf(t);
      expect((await call(t, "GET", `/angebote/${id}/pdf`)).status).toBe(404);
      await call(t, "POST", `/angebote/${id}/festschreiben`);
      const response = await request(t, "GET", `/angebote/${id}/pdf`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/pdf");
      expect(response.headers.get("content-disposition")).toMatch(/Angebot-/);
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    });

    it("genügt angebote:lesen", async () => {
      const t = await token(SCOPES);
      const id = await festgeschrieben(t);
      const lesen = await token(["angebote:lesen"]);
      expect((await request(lesen, "GET", `/angebote/${id}/pdf`)).status).toBe(200);
    });
  });

  describe("POST /angebote/{id}/entscheidung", () => {
    it("trägt angenommen und abgelehnt ein und nimmt die Antwort mit null zurück", async () => {
      const t = await token(SCOPES);
      const id = await festgeschrieben(t);
      const angenommen = await call(t, "POST", `/angebote/${id}/entscheidung`, { decision: "angenommen" });
      expect(angenommen.status).toBe(200);
      expect(angenommen.json).toMatchObject({ decision: "angenommen", listStatus: "angenommen" });
      expect(angenommen.json!.decidedAt).toEqual(expect.any(String));
      const zurueck = await call(t, "POST", `/angebote/${id}/entscheidung`, { decision: null });
      expect(zurueck.json).toMatchObject({ decision: null, listStatus: "offen", decidedAt: null });
      const abgelehnt = await call(t, "POST", `/angebote/${id}/entscheidung`, { decision: "abgelehnt" });
      expect(abgelehnt.json).toMatchObject({ decision: "abgelehnt", listStatus: "abgelehnt" });
    });

    it("lehnt einen Entwurf mit 422 ab und ungültige Eingaben mit 400", async () => {
      const t = await token(SCOPES);
      const id = await entwurf(t);
      expect((await call(t, "POST", `/angebote/${id}/entscheidung`, { decision: "angenommen" })).status).toBe(422);
      expect((await call(t, "POST", `/angebote/${id}/entscheidung`, { decision: "vielleicht" })).status).toBe(400);
    });
  });

  describe("POST /angebote/{id}/rechnung", () => {
    it("legt den Rechnungsentwurf aus dem Angebot an, der sich danach festschreiben lässt", async () => {
      const t = await token(SCOPES);
      const id = await festgeschrieben(t);
      const created = await call(t, "POST", `/angebote/${id}/rechnung`);
      expect(created.status).toBe(201);
      expect(created.json).toMatchObject({ status: "draft", gross: 178_500 });
      const invoiceId = created.json!.id as string;
      const quote = await call(t, "GET", `/angebote/${id}`);
      expect(quote.json).toMatchObject({ invoiceId, listStatus: "abgerechnet" });
      const final = await call(t, "POST", `/rechnungen/${invoiceId}/festschreiben`);
      expect(final.status).toBe(200);
      expect(final.json!.number).toEqual(expect.any(String));
    });

    it("legt nie eine zweite Rechnung an: 409 nennt die vorhandene in existingId", async () => {
      const t = await token(SCOPES);
      const id = await festgeschrieben(t);
      const first = await call(t, "POST", `/angebote/${id}/rechnung`);
      const second = await call(t, "POST", `/angebote/${id}/rechnung`);
      expect(second.status).toBe(409);
      expect(second.json!.error).toMatchObject({ code: "conflict", existingId: first.json!.id });
      expect(await sql`select count(*)::int as n from invoices`).toEqual([{ n: 1 }]);
    });

    it("rechnet weder Entwurf noch abgelehntes Angebot ab", async () => {
      const t = await token(SCOPES);
      const draft = await entwurf(t);
      expect((await call(t, "POST", `/angebote/${draft}/rechnung`)).status).toBe(422);
      const id = await festgeschrieben(t);
      await call(t, "POST", `/angebote/${id}/entscheidung`, { decision: "abgelehnt" });
      const response = await call(t, "POST", `/angebote/${id}/rechnung`);
      expect(response.status).toBe(422);
      expect(response.json!.error!.message).toMatch(/abgelehnt/);
      expect(await sql`select count(*)::int as n from invoices`).toEqual([{ n: 0 }]);
    });
  });
});
