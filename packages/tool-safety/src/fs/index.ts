/**
 * `@crewhaus/tool-safety/fs` — filesystem operations on caller-named paths
 * that contain the LEAF and everything under it, not just the directory the
 * caller named.
 *
 * - {@link resolveContained}: where a path physically lands, links followed
 *   the way the kernel follows them, refused if outside the root.
 * - {@link physicalPath}: the same walk for an absolute path, with no root to
 *   stay inside; it throws where the kernel would fail (a link loop, a
 *   directory that cannot be searched, a path longer than the system takes).
 *   {@link physicalPlace} returns that as a failure,
 *   {@link unresolvedReason} is why a place could not be looked up, and
 *   {@link resolveAmong} asks for a place inside one root of several.
 * - {@link physicalFromIn}: where a link's text leads from the directory that
 *   holds it, and whether that is inside a root. An {@link Overlay} answers for
 *   entries a plan is about to make; it throws as {@link physicalPath} does.
 * - {@link samePlace} / {@link placeKey} / {@link placesOverlap} /
 *   {@link relativeToPlace}: whether two paths lead to the same entry, or one
 *   beneath the other, however each is spelled.
 * - {@link placeOnDisk}: where a path lands, spelled as the disk spells it, for a
 *   text that has to stand for the place.
 * - {@link openForRead}: at most N bytes of a contained regular file.
 * - {@link writeFileSafe} / {@link beginAtomicWrite}: temp + rename, never
 *   through a link, permission bits kept on overwrite.
 * - {@link appendContained}: an in-place append that never follows a link
 *   or opens a file outside the root.
 * - {@link createExclusive}: a new file at an exact name, refused if
 *   anything (a dangling link included) is already there.
 * - {@link ensureDirContained}: `mkdir -p` that does not follow a link out.
 * - {@link walkContained}: the one walk; links and special files reported,
 *   never followed.
 * - {@link copyTreeSafe}: a planned copy with every destination path and
 *   every link's new target checked before a byte is written.
 * - {@link checkRelocatedLinks}: before a rename, every link in the tree
 *   judged from where the rename will put it; no content budget.
 * - {@link probeKind} / {@link assertRegularFile}: what a path is, without
 *   opening it.
 * - {@link homeHeldBy}: the home directory a directory is equal to or an
 *   ancestor of, with links followed.
 * - {@link protectedRootsOf} / {@link protectedRootHolding} /
 *   {@link protectedRootBeneath}: the run's own record (session logs,
 *   spilled tool results, proof bundles) and the files that control it (the
 *   harness's run files, settings, gate records, environment files, compiled
 *   bundle and dependencies, Hangar's directory), which a tool that writes beneath a directory refuses to reach.
 *   {@link keptPlaces} asks the same of many paths and looks the roots up once,
 *   {@link protectedRootLinkedInto} names the root a link carries a path into,
 *   {@link rootsBesideStore} leaves out the root a tool keeps its own store
 *   in, and {@link foldedName} is one name, {@link foldedPath} an absolute
 *   path, as a filesystem that folds names compares it.
 * - {@link namesGitDirectory} / {@link landsInGitDirectory}: whether a path
 *   lies in a repository's git directory, which a tool that writes beneath a
 *   directory also refuses to reach ({@link gitDirectoryWriteRefusal}).
 * - {@link recordChain} / {@link chainUnchanged}: the identity of every
 *   directory from a root down to one inside it, and whether each is still
 *   the same real directory, so a removal can re-check before and after each
 *   step.
 * - {@link credentialRootsOf} / {@link isCredentialFileName}: the files a run
 *   keeps from its tools, by the roots on its bridge and by name;
 *   {@link isHeldFile} and {@link heldInTree} ask of one path and of a tree, and
 *   {@link heldFileRefusal} is the refusal.
 * - {@link inStateDirectory} / {@link namesStateDirectory}: whether a path's names, or a text,
 *   lead into a harness's state directory, in which the file tools of a conversation that used
 *   a person's profile notes write nothing but for its worktrees ({@link inWorktreeOf});
 *   {@link notesKeptOutRefusal} is the refusal.
 *
 * Every refusal is a {@link SafeFsFailure} naming the caller's path and the
 * reason, never where an escaping path led or what is there. {@link quotePath}
 * is how it writes that path, for a caller's own refusals.
 */
export {
  type SafeFsCode,
  type SafeFsFailure,
  SafeFsError,
  quote as quotePath,
  unresolvedReason,
} from "./failure";
export { type FileKind, fileKind } from "../streams/file";
export {
  type DirChain,
  type DirIdentity,
  _setDescriptorPathSupportForTest,
  chainUnchanged,
  recordChain,
} from "./descriptor";
export { homeHeldBy } from "./home";
export { type KindProbe, assertRegularFile, probeKind } from "./kind";
export {
  type Contained,
  type Overlay,
  PATH_MAX,
  type PlannedEntry,
  type ResolveOptions,
  diskName,
  joinRel,
  lstatEntry,
  physicalFromIn,
  physicalPath,
  physicalPlace,
  placeOnDisk,
  placesOverlap,
  readLinkText,
  relativeToPlace,
  resolveAmong,
  resolveContained,
} from "./resolve";
export { placeKey, samePlace } from "./place";
export {
  type ContainedFd,
  type ContainedRead,
  type OpenForReadFdOptions,
  type OpenForReadOptions,
  type ReadLimit,
  _setOpenHooksForTest,
  openForRead,
  openForReadFd,
  openForReadSync,
} from "./read";
export {
  type AppendOptions,
  type AppendResult,
  type AtomicWriter,
  type CreateExclusiveOptions,
  type CreatedExclusive,
  type DirSymlinkPolicy,
  type EnsureDirOptions,
  type EnsuredDir,
  type LeafSymlinkPolicy,
  type WriteOptions,
  type WriteResult,
  appendContained,
  appendRefusal,
  beginAtomicWrite,
  createExclusive,
  ensureDirContained,
  writeFileSafe,
} from "./write";
export {
  type Unreadable,
  type WalkDecision,
  type WalkEntry,
  type WalkOptions,
  type WalkResult,
  type WalkTruncation,
  walkContained,
} from "./walk";
export {
  RELOCATE_DEFAULTS,
  type RelocateOptions,
  type RelocateResult,
  checkRelocatedLinks,
} from "./relocate";
export {
  type CopyEntry,
  type CopyOptions,
  type CopyResult,
  type CopySkip,
  type CopySymlinkPolicy,
  copyTreeSafe,
} from "./copy";
export {
  credentialRootsOf,
  foldedName,
  foldedPath,
  gitDirectoryWriteRefusal,
  type KeptPlaces,
  type ProtectedRoots,
  type PlacedPath,
  heldFileRefusal,
  heldInTree,
  isCredentialFileName,
  isCredentialName,
  isHeldFile,
  keptPlaces,
  landsInGitDirectory,
  namesGitDirectory,
  protectedRootBeneath,
  protectedRootHolding,
  protectedRootLinkedInto,
  protectedRootsBeneath,
  protectedRootsOf,
  protectedWriteRefusal,
  rootsBesideStore,
  unplacedRefusal,
} from "./protected";
export {
  NOTES_KEPT_OUT,
  inStateDirectory,
  inWorktreeOf,
  namesStateDirectory,
  notesKeptOutRefusal,
} from "./state-directory";
