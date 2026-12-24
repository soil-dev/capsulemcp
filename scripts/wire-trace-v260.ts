/**
 * Wire-trace for contact associations, additional job titles and team
 * membership — invoke the REAL tool code against the live API and
 * assert that Capsule accepts each shape and the effect holds:
 *
 *   1. list_association_types (undocumented path)
 *   2. list_teams embed=memberships (absent without the embed)
 *   3. add / remove association, from both ends, seen on both parties
 *   4. an association type's fromType / toType is enforced per end
 *   5. add / remove additional job title; refused for an organisation
 *
 * Run with:
 *   CAPSULE_API_TOKEN=<write-scoped> npx tsx scripts/wire-trace-v260.ts
 *
 * Makes REAL Capsule API calls. Records are created with
 * ZZZ-MCP-WT260-* names and deleted in a finally block; if the script
 * crashes, search Capsule for 'ZZZ-MCP-WT260' and clean up manually.
 * Job titles are shared account-wide, so the trace reuses the exact
 * spelling of one that already exists instead of adding a new title.
 * Output is counts and verdicts only, never account data.
 */

type Row = { id: number; [k: string]: unknown };
type PartyResult = {
  party: {
    id: number;
    type?: string;
    jobTitle?: string | null;
    associations?: Row[];
    additionalJobTitles?: Row[];
  };
};

let checks = 0;
function check(label: string, cond: boolean, detail: string) {
  checks++;
  if (!cond) throw new Error(`✗ [${label}] ${detail}`);
  console.log(`  ✓ ${label} — ${detail}`);
}

async function rejects(op: () => Promise<unknown>): Promise<string> {
  try {
    await op();
  } catch (err) {
    return (err as Error).message;
  }
  return "";
}

async function main() {
  if (!process.env["CAPSULE_API_TOKEN"]) {
    console.error("CAPSULE_API_TOKEN not set");
    process.exit(1);
  }
  const P = await import("../src/tools/parties.js");
  const M = await import("../src/tools/metadata.js");
  const { listEmployees } = await import("../src/tools/audit.js");

  const { partyAssociationDefinitions } = await M.listAssociationTypes({});
  const types = partyAssociationDefinitions as Array<
    Row & { associationType: string; fromType: string | null; toType: string | null }
  >;
  check("association types", types.length > 0, `${types.length} types returned`);

  const plain = (await M.listTeams({})).teams as Array<Record<string, unknown>>;
  const full = (await M.listTeams({ embed: "memberships" })).teams as Array<
    Record<string, unknown>
  >;
  check(
    "memberships",
    plain.every((t) => !("memberships" in t)) && full.every((t) => Array.isArray(t["memberships"])),
    `absent by default, present on all ${full.length} teams with the embed`,
  );

  const created: number[] = [];
  const create = async (input: Parameters<typeof P.createParty>[0]) => {
    const { party } = (await P.createParty(input)) as PartyResult;
    created.push(party.id);
    return party.id;
  };
  const read = async (id: number) =>
    ((await P.getParty({ id, embed: "associations,additionalJobTitles" })) as PartyResult).party;

  try {
    const org = await create({ type: "organisation", name: "ZZZ-MCP-WT260-org" });
    const person = await create({
      type: "person",
      firstName: "ZZZ-MCP-WT260",
      lastName: "person",
    });

    const anyEnds = types.find((t) => t.fromType === null && t.toType === null);
    const personToOrg = types.find((t) => t.fromType === "PERSON" && t.toType === "ORGANISATION");
    const type = anyEnds ?? personToOrg;
    if (!type) throw new Error("no association type usable between a person and an organisation");

    const added = (await P.addPartyAssociation({
      partyId: person,
      associationTypeId: type.id,
      toPartyId: org,
    })) as PartyResult;
    const row = added.party.associations?.[0];
    check(
      "add association",
      row?.["definition"] === type.id && row["fromParty"] === person && row["toParty"] === org,
      "stored with bare ids; the updated party filled the omitted end",
    );
    check(
      "both parties",
      (await read(org)).associations?.[0]?.id === row!.id,
      "the same row id shows on the other party",
    );
    check(
      "duplicate",
      /already associated/.test(
        await rejects(() =>
          P.addPartyAssociation({ partyId: person, associationTypeId: type.id, toPartyId: org }),
        ),
      ),
      "422 surfaced",
    );
    check(
      "list_employees",
      (await listEmployees({ partyId: org, page: 1, perPage: 25 })).parties.length === 0,
      "an associated person is not an employee",
    );
    if (personToOrg) {
      const message = await rejects(() =>
        P.addPartyAssociation({
          partyId: person,
          associationTypeId: personToOrg.id,
          fromPartyId: org,
        }),
      );
      check("direction", message !== "", `PERSON→ORGANISATION type refused reversed: ${message}`);
    }
    const args = { partyId: person, associationId: row!.id };
    const gone = await P.removePartyAssociationById(args);
    const again = await P.removePartyAssociationById(args);
    check(
      "remove association",
      gone["alreadyRemoved"] === false && again["alreadyRemoved"] === true,
      "removed, then idempotent",
    );
    check("removed on both", (await read(org)).associations?.length === 0, "gone from the org too");

    const { parties } = (await P.searchParties({ q: "a", page: 1, perPage: 100 })) as {
      parties: Array<{ jobTitle?: string | null }>;
    };
    const title = parties.find((p) => p.jobTitle)?.jobTitle;
    if (!title) throw new Error("no existing job title to reuse; skipping to avoid adding one");
    const titled = (await P.addPartyAdditionalJobTitle({
      partyId: person,
      title,
      organisationId: org,
    })) as PartyResult;
    const job = titled.party.additionalJobTitles?.[0];
    check(
      "add job title",
      job?.["title"] === title && job["organisation"] === org,
      "stored and returned",
    );
    check(
      "job title on an organisation",
      /is an organisation/.test(
        await rejects(() =>
          P.addPartyAdditionalJobTitle({ partyId: org, title, organisationId: org }),
        ),
      ),
      "Capsule's silent no-op surfaces as an error",
    );
    const jobArgs = { partyId: person, additionalJobTitleId: job!.id };
    const jobGone = await P.removePartyAdditionalJobTitleById(jobArgs);
    const jobAgain = await P.removePartyAdditionalJobTitleById(jobArgs);
    check(
      "remove job title",
      jobGone["alreadyRemoved"] === false &&
        jobAgain["alreadyRemoved"] === true &&
        (await read(person)).additionalJobTitles?.length === 0,
      "removed, then idempotent",
    );
  } finally {
    for (const id of created.reverse()) {
      const r = await P.deleteParty({ id, confirm: true });
      console.log(`  cleanup: ${JSON.stringify(r)}`);
    }
  }
  console.log(`\n✓ wire-trace complete — ${checks} checks passed against the live API.`);
}

main().catch((err) => {
  console.error("\n✗ wire-trace failed:", err);
  process.exit(1);
});
