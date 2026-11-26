// The story of this database, branch by branch, with buttons that jump to each moment.

const POST_BRANCHING = "https://blog.antoinekh.dev/posts/infrahub-branching-cost/";
const LAB = "https://github.com/antoinekh/labs/tree/master/infrahub_branching";

// What explorer/stack/scenario.py did on each branch; the OpsMill demo branches get a generic line.
const STORIES = {
  "maint-rr-lys-01": "rr-lys-01 goes into maintenance; the PEs that peer with it get a backup session to rr-mrs-01. Meanwhile main sets rr-lys-01 to down: a conflict, resolved for the branch, then merged through a proposed change.",
  "rebase-demo": "Created before an owner change on main, then rebased: its branched_from moved, and it now reads the new owner.",
  "pci-onboarding": "svc-pe-par-01-1 becomes PCI-DSS and is attached to the uncertified fw-par-02, then fixed: attached to fw-par-01 only. Left open.",
  "cleanup-lys": "A bad cleanup: three Lyon services set to low, svc-pe-lys-02-2 deleted. Merged.",
  "rollback-cleanup-lys": "The rollback: the old values written back, the deleted service created again with a new id. Merged.",
  "bulk-owner": "The owner of 10 services changed, the diff refreshed, left open.",
  "demo-edge-maintenance": "On the OpsMill demo objects: two devices in maintenance, one VLAN deleted, a proposed change opened.",
};

// Objects that several branches wrote, found by counting the branch edges per object; each button reads it on that branch.
const FAVOURITES = [
  ["rr-lys-01", "Status active, down on main, maintenance on the branch: a conflict resolved for the branch, then merged. Drag the timeline on main.", ["main", "maint-rr-lys-01"]],
  ["pe-lys-02", "Written by three branches: a backup BGP session, the bad cleanup of its services, then the rollback.", ["maint-rr-lys-01", "cleanup-lys", "rollback-cleanup-lys"]],
  ["svc-pe-lys-02-2", "Deleted by the cleanup, created again by the rollback with a new id: two Node vertices, one name.", ["cleanup-lys", "rollback-cleanup-lys", "main"]],
  ["svc-pe-lys-03-1", "Criticality critical, low, then critical again; its owner differs on the open bulk-owner branch.", ["cleanup-lys", "bulk-owner", "main"]],
  ["svc-pe-par-01-1", "PCI-DSS only on pci-onboarding: attached to fw-par-02, then to fw-par-01. Main does not see it.", ["pci-onboarding", "main"]],
  ["svc-pe-par-01-2", "Criticality low on rebase-demo; the branch was rebased after an owner change on main.", ["rebase-demo", "main"]],
  ["atl1-core1", "OpsMill demo device: two open branches change it in two different ways.", ["platform-conflict", "demo-edge-maintenance", "main"]],
];

export function scenarioPanel(h, { g, setContext, select, findByLabel, runPreset, openDiffForBranch, branchPill, shortTime, showChanges, showMerge, readField }) {
  const beforeMerge = (name) => g.branchByName.get(name).mergeUs - 1e6;
  const questions = [
    ["What did maint-rr-lys-01 change, and where is its conflict with main?", [["Show", () => showChanges("maint-rr-lys-01", beforeMerge("maint-rr-lys-01"))]]],
    ["Which value of rr-lys-01 status does Infrahub read, and why?", [["On main", () => readField("rr-lys-01", "status", "main", g.endUs)], ["Before the merge", () => readField("rr-lys-01", "status", "main", beforeMerge("maint-rr-lys-01"))]]],
    ["What did the merge of cleanup-lys write to main?", [["Show", () => showMerge("cleanup-lys")]]],
    ["How did the rollback bring back the deleted service?", [["Show", () => showChanges("rollback-cleanup-lys", beforeMerge("rollback-cleanup-lys"))]]],
    ["Which services does the pci-onboarding branch affect?", [["Show", () => showChanges("pci-onboarding", g.endUs, { impact: true })]]],
    ["Which fields does the bulk-owner branch change?", [["Show", () => showChanges("bulk-owner", g.endUs)]]],
    ["Which services sit behind rr-lys-01?", [["Traverse", () => runPreset("rr")]]],
    ["Does the PCI rule hold, before and after the fix?", [["Before", () => runPreset("pci-fail")], ["After", () => runPreset("pci-fix")]]],
  ];
  const branches = g.branches.filter((branch) => branch.hierarchy_level === 2);
  const writes = new Map();
  for (let edge = 0; edge < g.M; edge++) {
    const name = g.strings[g.stBranch[g.eStamp[edge]]];
    writes.set(name, (writes.get(name) ?? 0) + 1);
  }
  const go = (text, action) => h("button", { class: "pill", onclick: action }, text);
  return h(
    "div",
    { class: "notebook" },
    h(
      "p",
      { class: "lede" },
      `A clean Infrahub ${g.meta.infrahub} with the OpsMill demo data and a 3-site backbone, then a scenario of branches. Everything here is read from its Neo4j graph. `,
      h("a", { href: POST_BRANCHING, target: "_blank", rel: "noopener" }, "Branching post"),
      " · ",
      h("a", { href: LAB, target: "_blank", rel: "noopener" }, "Lab"),
    ),
    h("h3", {}, "Branches, in order"),
    h(
      "ol",
      { class: "story" },
      branches.map((branch) =>
        h(
          "li",
          {},
          h("div", { class: "story-head" }, branchPill(branch.name), h("span", { class: `status s-${(branch.status ?? "").toLowerCase()}` }, branch.status)),
          h("p", {}, STORIES[branch.name] ?? "Created by the OpsMill demo script."),
          h(
            "p",
            { class: "muted small mono" },
            `created ${shortTime(branch.createdUs)}`,
            branch.branchedFromUs - branch.createdUs > 1e6 ? ` · rebased ${shortTime(branch.branchedFromUs)}` : "",
            branch.mergeUs ? ` · merged ${shortTime(branch.mergeUs)}` : "",
            ` · ${(writes.get(branch.name) ?? 0).toLocaleString("en-US")} edges`,
          ),
          h(
            "div",
            { class: "pills" },
            go("Read it now", () => setContext(branch.name, g.endUs)),
            branch.mergeUs && go("Main before the merge", () => setContext("main", branch.mergeUs - 1e6)),
            branch.mergeUs && go("Main after the merge", () => setContext("main", (branch.updatedUs ?? branch.mergeUs) + 1e6)),
            go("Its diff", () => openDiffForBranch(branch.name)),
          ),
        ),
      ),
    ),
    h("h3", {}, "Questions to try"),
    h(
      "ul",
      { class: "plain" },
      questions.map(([text, actions]) => h("li", {}, `${text} `, actions.map(([label, action]) => go(label, action)))),
    ),
    h("h3", {}, "Objects that show the branch effect"),
    h(
      "ul",
      { class: "plain" },
      FAVOURITES.map(([label, text, branches]) =>
        h(
          "li",
          {},
          h("b", { class: "mono" }, label),
          ` ${text} `,
          h("span", { class: "pills" }, branches.map((name) => go(name, () => (setContext(name, g.endUs), select(findByLabel(label)))))),
        ),
      ),
    ),
    h("h3", {}, "The read rules"),
    h(
      "ul",
      { class: "plain" },
      h("li", {}, "A branch reads main frozen at branched_from, plus its own edges at the read time."),
      h("li", {}, "An attribute reads its edges by branch_level, then from; a relationship reads by from only."),
      h("li", {}, "The first edge wins; if its status is deleted, the value or the link is gone."),
    ),
  );
}
