# @crewhaus/people-service

Profile management for Home and `crewhaus people` ([#521](https://github.com/crewhaus/factory/issues/521),
[module brief 329](https://github.com/crewhaus/docs/blob/main/module-briefs/329-people-service.md)).
It holds the rules a profile obeys and who may do what with one; [`@crewhaus/people`](https://github.com/crewhaus/factory/tree/main/packages/people)'s
vault keeps the records. It never enters a compiled harness, and a test fails if an emitter names it.

```ts
import { createPeopleAdmin } from "@crewhaus/people-service";

const admin = createPeopleAdmin({
  vault, // openVault(...) from @crewhaus/people/vault
  receipts: (request, effect) => control.commands.submit(request, effect),
  actor, // the acting principal, prn_…
});
const person = await admin.createPerson({ kind: "personal", label: "Sam" });
```

## Commands and reads

Every change is one command in Home's workspace ledger: its receipt is accepted before the vault
changes, and it holds ids and counts, never a note. The receipts port is shaped like
`@crewhaus/control-service`'s `commands.submit`, which the CLI passes in; this package imports neither
control-service nor access-control. Reads write nothing.

| Function | What it does |
|---|---|
| `setup`, `vaultState`, `rotateKeys` | set up the vault, say where its key is (never the key), rotate it |
| `listPersons`, `createPerson`, `getPerson`, `updatePerson` | profiles: personal, group (`audience`) and made-up (`synthetic`) |
| `listClaims`, `addClaim`, `reviseClaim`, `reviewClaim`, `reviewList` | notes, and the review tray |
| `previewExport`, `writeExport` | `crewhaus.people.v1`, with a fingerprint the preview and the file share |
| `activity` | what changed, by count, newest first |
| `planErasure`, `runErasure` | a dry run, then the erasure after the profile's name is typed |
| `createGrant`, `revokeGrant`, `listGrants`, `manifestFor` | let a harness use a profile, end that, and show who may read what |

A revoke that answers `ok` has ended the grant, and says how many waiting requests it withdrew from the
conversations that used it. When it could not check them all it says why (`unchecked`), and when
it knows which are still open, or what is in the way, it names them (`problem`). Revoking the same
grant again writes no record: it repeats that check, and puts the harness's index right. A conversation the
session store has let go of is not one left unchecked, as far as a run on record or the line that started it as
a sub-agent tells when it was last used.

A harness key that can't be read does not stop a revoke or an erasure: the harness's index is deleted instead,
so it finds no grant there until a note or grant on one of the others changes (`notIndexed`). A note change and a
repeated revoke leave the index there as it is. A revoke that is
refused has not ended the grant on record: its message says what to put right. A grant whose own file can't be
read, or is gone while a harness still holds its pack, is refused like that too, but it is taken out of every
harness first. Keep or restore the file: without it an erasure can't find the conversations that used the grant.
`listGrants` and `manifestFor` count the grant files they could not read (`unread`), and name them to the
vault's owner (`unreadGrants`). What a harness holds of another grant whose file can't be read stays as it is.

A change to a profile or a note and the packs built from it are one vault write: the packs go first and
are built again last, so no pack holds a note its owner rejected, wherever the write stops. A pack no grant
on record accounts for goes too, on every harness, and the answer names each (`noRecord`): once a lost grant
file is restored, the next change of a note or grant there builds its pack again. A pack that can't be deleted on a harness the profile was
given to means the change is not made. The answer, a refusal too, names the harnesses that can't use the
profile's notes until its next note or grant change (`notBuilt`), and those whose pack folder can't be cleared
although no grant names them (`notCleared`). `changeProfile` is that write, for other code that changes notes.
While a grant file can't be read, no profile or note changes.

## The rules

- Health and worldview notes are special by nature. A special note is only ever stated, never
  observed or inferred.
- Sensitive and special notes start as suggestions and count only once the owner keeps them.
- A profile about someone else needs a basis (guardian or carer, their agreement, or an agreement
  with them), and holds no special note until their agreement can be recorded.
- A rejected note's keyed fingerprint keeps the same words out of that area, in any spelling, until
  the note is reopened.
- A profile's kind never changes. An off-limits area takes no note.
- Notes are compare-and-set: an edit made against an old revision is refused with the note as it
  stands.

## Who may do what

`authorizePerson(row, principal, permission)` is the policy, over one index row. No workspace role
implies anything: a Home owner who is not a profile's owner, custodian or named viewer holds nothing
on it.

| Who | Holds |
|---|---|
| The owner | every permission on that profile |
| A custodian | all but what the basis withholds: export, for a profile kept by agreement |
| A viewer the owner named | `people.person.read` |
| Anyone else | nothing |

Adding a profile (`people.space.use`) belongs to the space's owner, the member who set profiles up.
"Not allowed" and "no such profile" are the same answer, byte for byte.

## Export

UTF-8 JSON with sorted keys, ending in a newline: the profile, its notes and its rejected notes.
Sensitive notes are left out unless asked for; rejected ones go in so they stay rejected. Every
string passes the credential masker, and the preview counts the notes it masked. A file is written
`0600`, never through a link, and never over an existing file without `force`.

## Erasure

`planErasure` writes nothing. It counts what goes, lists what stays (downloaded exports, backups made
before today, a space key that environment custody cannot rotate) and answers a nonce good for ten
minutes. `runErasure` refuses an expired nonce, a profile that changed since the dry run, and a typed
name that is not the profile's. The write that marks the profile deletes its packs. The person then leaves
every harness's index, and a pack folder or grant file that can't be read stops the erasure there.

Then it goes through the harnesses. One that is finished is marked so, and a later run passes it over, unless a
conversation used the profile there since, or, when the place it was finished in held nothing of them, one named as
staying is where that run looks. A finished one that is not there, or can't be read, is listed and does not hold the
erasure up by itself; what the others learned waits until it can be searched.
One that can't be erased now (it is not here, a run has not stopped, part of it can't be read, its
conversations are looked for in another place) does not keep the others from it: the erasure stops after the last
harness and says what each of them needs. A later run looks for a harness's conversations where the first one
did. It takes another place when the first held nothing of them, neither a file nor a request, and this one
does, or when nothing says that the harness was used. A harness with no folder for conversations at all is
finished too.

What a harness learned goes only while each harness the profile was given to, and that was registered here when the
erasure began, can be searched for a copy of it: once it is gone nothing leads to a copy. It goes after the copies, and
stays while one of them can't be deleted. Any other harness, or a shared store, that can't be searched holds nothing up,
and the erasure says that there is one.

What stays is listed. A conversation whose log is not where the harness keeps its own is named by id, also one
that used the profile only after the mark, and one that was there when the erasure began and is gone when its
turn comes. A harness whose own list of conversations (`touched.jsonl`) names one under a grant with no record is
listed, since it may be this profile's, and so is one whose list is there and can't be read; one that is not there
is asked only when the profile was given to it. That list is what is asked: a
conversation that only its own log connects with a lost grant is not looked for. The harnesses that lost a pack no
grant accounts for (`noRecord`) are kept in the mark: a run that stops names them (`ErasureStoppedError.left`, or
the refusal), and so does the one that ends the erasure.

Last, it deletes the person's key, then their records, rotates the space key, and records that an erasure
happened, with ids and counts only. A run that stopped part way is finished by running it again.
