/**
 * What a harness can know, by name: one word for each store, and what an item is called from
 * its id alone. Small and with no import, because the inspector's table of kinds loads with the
 * console itself; `../views/knowledge-models.js` holds the rest.
 */

const own = (table, key) => (Object.hasOwn(table, String(key)) ? table[key] : undefined);
/** "in_progress" as a person reads it. */
export const plain = (word) => {
  const words = String(word).replace(/[_-]+/g, " ").trim();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

/** One of each thing a harness can know, and several. */
export const STORE_WORDS = Object.freeze({
  facts: ["Fact", "Facts"],
  wiki: ["Article", "Articles"],
  plans: ["Plan", "Plans"],
  goals: ["Goal", "Goals"],
  focus: ["Focus", "Focus"],
  requirements: ["Requirement", "Requirements"],
  sessions: ["Conversation", "Conversations"],
  lessons: ["Lesson", "Lessons"],
  suggestions: ["Suggestion", "Suggestions"],
  datasets: ["Dataset", "Datasets"],
  documents: ["Document", "Documents"],
  records: ["Record", "Records"],
  tasks: ["Task", "Tasks"],
  shared: ["Shared fact", "Shared facts"],
});

/** What a search can find besides what a harness knows. */
export const FOUND_WORDS = Object.freeze({
  harness: ["Harness", "Harnesses"],
  session: ["Conversation", "Conversations"],
  run: ["Run", "Runs"],
  decision: ["Decision", "Decisions"],
  work: ["Work item", "Work items"],
  criterion: ["Criterion", "Criteria"],
  dataset: ["Dataset", "Datasets"],
  grader: ["Grader", "Graders"],
});

export function storeWord(store, count = 1) {
  const words = own(STORE_WORDS, store) ?? own(FOUND_WORDS, store);
  return words === undefined ? plain(store ?? "Item") : words[count === 1 ? 0 : 1];
}

/** An item id's own parts. The grammar is Home's: this only splits what Home printed. */
export function idParts(id) {
  const [store = "", spec = "-", partition = "-", rest = ""] = String(id ?? "").split("~");
  const [localId, version] = rest.split("@");
  return { store, spec, partition, localId: localId ?? "", version: version ?? null };
}

/** The stores whose ids a person wrote, or can tell apart. */
const NAMED_STORES = new Set(["wiki", "plans", "goals", "requirements", "datasets"]);

/** What the inspector's heading calls an item, from its id alone: "Fact", "Article billing-faq". */
export function knowledgeTitle(ref) {
  const { store, localId } = idParts(ref?.id);
  const word = storeWord(store);
  return NAMED_STORES.has(store) && localId !== "" ? `${word} ${localId}` : word;
}
