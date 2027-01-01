/**
 * What each shell `sh` may be runs for a line, and that a deny or ask that
 * names it fires: bash 3.2 (macOS), bash 5 (Fedora), dash (Debian and
 * Ubuntu) and busybox ash (Alpine). See `./shell-reader.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type OperativeValue,
  type ProgramWords,
  type ShellWork,
  compilePattern,
  linesRunBy,
  matchesPattern,
  programWords,
  readShellChain,
  readShellLine,
  readsShellOnInput,
  shellProgramWords,
  shellRestrictReading,
  shellRestrictSpellings,
} from "./index";
import { ALL_DIALECTS, readShell } from "./shell-reader";

/** By the words `zzrun` was run with, the shells that run it so: `3` and `5` are bash, `d` dash, `a` ash. */
type Ran = Readonly<Record<string, string>>;
/** A line, and what ran: the shells alone where it was `zzrun a`. */
type Row = readonly [string, string | Ran];

/**
 * Lines that run the stub `zzrun`, by the rule of the grammar each needs.
 * Measured: each line handed to `sh -c` in each shell, in a folder of its own.
 */
const TABLE: Readonly<Record<string, ReadonlyArray<Row>>> = {
  "a descriptor is closed": [
    [">&- zzrun a", "35da"],
    ["2>&-zzrun a", "35"],
    ["<&\\\n- zzrun a", "35da"],
    ["2>& -zzrun a", "35"],
  ],
  "a line break inside an operator or before its word": [
    [">\\\n&2 zzrun a", "35da"],
    ["<<\\\n- E zzrun a\nE", "35da"],
    ["> \\\n f zzrun a", "35da"],
    ["&\\\n>f zzrun a", "35a"],
  ],
  "`&` before `>` ends a command": [
    [": &>f zzrun a", "d"],
    [": &>>f zzrun a", "d"],
    ["&>f zzrun a", "35a"],
    ["2&>f zzrun a", "da"],
    ["zzrun a 2&>f", { "zzrun a 2": "35d", "zzrun a": "a" }],
    [": &>>(zzrun a)", "a"],
    [": &>f bash -c '>&- zzrun a'", "d"],
    ["zzrun &>>(cat) a", "a"],
    [": &>f bash -c '{q}>f zzrun a'", "d"],
  ],
  "a descriptor with a name or a long number": [
    ["{q}>f zzrun a", "5"],
    ["{q[0]}>f zzrun a", "5"],
    ["{q}<&0 zzrun a", "5"],
    ["99999999999>&- zzrun a", "3a"],
    ["zzrun a 12345678901>&-", { "zzrun a": "3a", "zzrun a 12345678901": "5d" }],
    ["zzrun a {q}>f", { "zzrun a {q}": "3da", "zzrun a": "5" }],
    ["zzrun a 10>f", { "zzrun a": "35a", "zzrun a 10": "d" }],
    ["zzrun a 12345678901>&-b", { "zzrun a b": "3", "zzrun a 12345678901 b": "5", "zzrun a": "a" }],
    ["zzrun a {q}>&-b", { "zzrun a {q} b": "3", "zzrun a {q}": "a" }],
  ],
  "an operator is the longest there is": [
    ["<- zzrun a", "35da"],
    ["<<<- zzrun a", "35"],
    [">|f zzrun a", "35da"],
    [": 2>>>(zzrun a)", "5a"],
    [": <<<<(zzrun a)", "5"],
  ],
  "`#` after a process substitution": [
    [": <(:)#x; zzrun a", "5a"],
    [": >(:)#x; zzrun a", "5a"],
  ],
  "a here-document ends at its own word": [
    ["cat <<E\n'\nE\nzzrun a #'", "35da"],
    ["cat <<-E\n\t'\n\tE\nzzrun a #'", "35da"],
    ["cat <<'E'\n$(\nE\nzzrun a", "35da"],
    ["cat <<E\n'\\\nE\nE\nzzrun a #'", "35da"],
    ["cat <<E; cat <<F\n'\nE\n'\nF\nzzrun a #'", "35da"],
    ["{ cat <<E; }\n'\nE\nzzrun a #'", "35da"],
    [': "$(cat <<E\n)\'\nE\nzzrun a)"', "5da"],
    [": $(cat <<E)\n'\nE\nzzrun a #'", "5"],
    ["cat <<E\na\\\nE\n'\nE\nzzrun a #'", "35da"],
    [": $(cat <<E\n); zzrun a\nE\n)", "3"],
    [": $(cat <<E\nit's\nE); zzrun 'a'", "5"],
    [": \"$(cat <<E\nit's\nE)\"; zzrun 'a'", "5"],
    ["cat <<'E\nF'\n'\nE\nF\nzzrun 'a'", "da"],
  ],
  "a here-document is read by a shell": [
    ["sh <<E\nzz\\\\run a\nE", "35da"],
    ["x=zzrun; sh <<E\n$x a\nE", "35da"],
    [": <<E\n' $(zzrun a)\nE", "35da"],
    [": <<E\n#`zzrun a`\nE", "35da"],
  ],
  "a shell is handed its input": [
    ["echo zzrun a | { :; sh; }", "35da"],
    ["echo zzrun a | eval sh", "35da"],
    ["echo zzrun a | sh -c sh", "35da"],
    ["f() { sh; }; echo zzrun a | f", "35da"],
    ["{ sh; } <<<'zzrun a'", "35"],
    ["exec <<<'zzrun a'; sh", "35"],
    ["sh /dev/stdin <<<'zzrun a'", "35"],
    [". /dev/stdin <<<'zzrun a'", "35"],
    ["echo zzrun a | sh /dev/stdin", "35da"],
    ["sh /dev/fd/3 3<<<'zzrun a'", "35"],
    ["ENV=/dev/stdin sh -i -c : <<<'zzrun a'", "35"],
    ["sh <(echo zzrun a)", "5a"],
    ["sh < <(echo zzrun a)", "5a"],
    ["coproc sh; echo 'zzrun a' >&${COPROC[1]}", "5"],
    ["sh <<<'sh <<<\"zzrun a\"'", "35"],
    ["sh <<<'echo zzrun a | sh'", "35"],
    ["cd /dev && sh ./stdin <<<'zzrun a'", "35"],
    ["cd /dev/fd && sh ./0 <<<'zzrun a'", "3"],
    ["BASH_ENV=<(echo zzrun a) bash -c :", "5"],
    ["env BASH_ENV=<(echo zzrun a) bash -c :", "5"],
    ["bash --rcfile <(echo zzrun a) -ic :", "5"],
    ["bash --init-file /dev/stdin -ic : <<<'zzrun a'", "35"],
    ['sh <<<\'sh <<<"sh <<<\\"zzrun a\\""\'', "35"],
    ['dash -c \'bash <<"E"\n$"zzrun" a\nE\'', "35d"],
    ["dash -c 'bash <<E\n$\"zzrun\" a\nE'", "35d"],
    ["bash -c 'dash <<<\": &>f zzrun a\"'", "35d"],
  ],
  "`case` inside a substitution": [
    [": $(case x in x) zzrun a;; esac)", "5da"],
    [': "$(case x in x) :;; esac; zzrun a)"', "5da"],
    [": <(case x in x) zzrun a;; esac)", "5a"],
    ["case x in x) :;; esac; zzrun a", "35da"],
    [": $(case x in x) :;; esac); zzrun a", "5da"],
    [': "$(case x in x) :;; esac)"; zzrun a; : ""', "35da"],
    ["echo $(cat <<E\n); zzrun a\nE\n) #", "3"],
  ],
  "a command after a reserved word": [
    ["time ! zzrun a", "35"],
    ["time A=1 zzrun a", "35"],
    ["time -p { zzrun a; }", "3"],
    ["coproc zzrun a", "5"],
    ["coproc N { zzrun a; }", "5"],
    ["coproc A=1 zzrun a", "5"],
    ["function f { zzrun a; }; f", "35a"],
    ["function f { A=1 zzrun a; }; f", "35a"],
    ["function f if zzrun a; then :; fi; f", "5a"],
    ["set -- 1; for i do zzrun a; done", "35da"],
    ["for i in 1; { zzrun a; }", "35"],
    ["set -- 1; for i do { zzrun a; }; done", "35da"],
    ["if case x in x) :;; esac then zzrun a; fi", "35da"],
    ["if [[ x ]] then zzrun a; fi", "5"],
    ["if [[ x && y ]] then zzrun a; fi", "5"],
    ["case x in x) zzrun a;; esac", "35da"],
    ["dash -c 'if(zzrun a); then :; fi'", "35d"],
    ["dash -c 'set -- a; for n do(zzrun $n); done'", "35d"],
  ],
  "`((` is arithmetic where its ends meet": [
    ["((#)) || zzrun a", "35"],
    ["if (( # )) then :; else zzrun a; fi", "5"],
    ["((zzrun a) )", "35da"],
    ["for ((;;)) do zzrun a; break; done", "35"],
    ["for ((i=1<<E;;))\ndo zzrun a; break; done", "35"],
    ["for ((i=1<<E;;))\ndo zzrun a; break; done\nE", "35"],
    [": $((: ')))'); zzrun 'a')", "35"],
    ["((: ')))'); zzrun 'a')", "35da"],
  ],
  "a builtin that runs a line": [
    ["trap 'zzrun a' EXIT", "35da"],
    ["trap -- 'zzrun a' EXIT", "35da"],
    ["eval -- zzrun a", "35"],
    ["jobs -x zzrun a", "35"],
    ["compgen -C 'zzrun a' x", { "zzrun a  x ": "3", "zzrun a compgen x ": "5" }],
    ["mapfile -C zzrun -c1 A <<<x", { "zzrun 0 x\n": "5" }],
    ["mapfile -tC 'zzrun a' -c 1 x <<<b", { "zzrun a 0 b": "5" }],
    ["mapfile -c1 -tC 'zzrun a' x <<<b", { "zzrun a 0 b": "5" }],
    ["compgen -aC zzrun b", { "zzrun  b ": "3", "zzrun compgen b ": "5" }],
    ["readarray -tn1 -C zzrun -c1 x <<<b", { "zzrun 0 b": "5" }],
  ],
  "`xargs` completes a command": [
    ["echo zzrun a | xargs env", "35da"],
    ["echo -c zzrun | xargs sh", { zzrun: "35da" }],
    ["echo 'zzrun a' | xargs -I% sh -c %", "35da"],
    ["echo zzrun | xargs -I% env % a", "35da"],
    [": | xargs -e zzrun a", "5da"],
    [": | xargs --eof zzrun a", "5d"],
    ["echo b | xargs -i zzrun a", "5da"],
    ["echo b | xargs --replace zzrun a", "5d"],
    [": | xargs -l zzrun a", "5d"],
    [": | xargs --max-lines zzrun a", "5d"],
    [": | xargs --max-ar 1 zzrun a", "5d"],
    [": | xargs --process-slot-var V zzrun a", "5d"],
    ["echo b | xargs -J % zzrun a", { "zzrun a b": "3" }],
    ["echo b | xargs -R 5 -I% zzrun a", "3"],
    ["echo b | xargs -S 255 -I% zzrun a", "3"],
    ["echo run | xargs -I% env zz% a", "35da"],
    ["echo run | xargs -I% sh -c 'zz% a'", "35da"],
    ["echo zzrun | xargs -I% sh -c 'true; % a'", "35da"],
    ["echo zzrun | xargs -I% sh -c ': $(% a)'", "35da"],
    ["echo zzrun a | xargs xargs", "5da"],
    ["echo b | xargs -iP zzrun a", "5da"],
    ["echo zzrun | xargs -i {} a", "a"],
    ["echo zzrun | xargs -i sh -c ':; {} a'", "5da"],
    ["echo zzrun | xargs --replace=% env % a", "5d"],
  ],
  "an assignment, whatever its name, subscript and value hold": [
    ["A\\\n=1 zzrun a", "35da"],
    ["A+\\\n=1 zzrun a", "35"],
    ["A=(1)x zzrun a", "35"],
    ["A=(1) zzrun a", "35"],
    ["A=( #)\n1) zzrun a", "35"],
    ["A=<(:)y zzrun a", "35a"],
    ["A[0 ]=1 zzrun a", "3"],
    ["A[1;2]=1 zzrun a", "3"],
    ["A[0]=1 zzrun a", "3"],
    ["A=$[1 ] zzrun a", "35"],
  ],
  "a word that comes to nothing, or to several": [
    ["x=; $x zzrun a", "35da"],
    ["x=' '; $x zzrun a", "35da"],
    ["$! zzrun a", "35da"],
    ["x=:; unset x; $x zzrun a", "35da"],
    ['"$@" zzrun a', "35da"],
    ["x='env zzrun'; $x a", "35da"],
    ["x=' zzrun'; $x a", "35da"],
    ["x='sh -c'; $x 'zzrun a'", "35da"],
    [">zzrun; x=zz*; $x a", "35da"],
    ["f() { $a $b $c $d zzrun a; }; a=env b=env c=env d=env; f; a= b= c= d=; f", "35da"],
    ["for d in; do :; done; zzrun a$d", "35da"],
    ["if [ ]; then x=b; fi; zzrun a$x", "35da"],
    ["[ ] && x=b; zzrun a$x", "35da"],
    ["x=b | :; zzrun a$x", "35da"],
    ["(x=b); zzrun a$x", "35da"],
    ["x=b sh -c :; zzrun a$x", "35da"],
    ["x=b; unset x; zzrun a$x", "35da"],
    ["f() { zzrun a$1; }; f", "35da"],
    ["sh -c 'zzrun a$1' sh", "35da"],
    ["x=b; sh -c 'zzrun a$x'", "35da"],
    ["set -- a; shift; zzrun a$1", "35da"],
    ["f() { $a $b $d a; }; a=env b= d=zzrun; f", "35da"],
    ["f() { $a $b $c $d a; }; a=env b= c=env d=zzrun; f", "35da"],
  ],
  "a variable's name ends where it ends": [
    ['x=zz; $x"run" a', "35da"],
    ["x=zz; $x\\run a", "35da"],
    ["x=zz; ${x}run a", "35da"],
    ["x\\\n=zzrun; $x a", "35da"],
    ["xy=zzrun; $x\\\ny a", "35da"],
  ],
  "each text a variable is given anywhere": [
    ["x=zzrun; (x=:); $x a", "35da"],
    ["x=zzrun; false && x=:; $x a", "35da"],
    ["f() { $x a; }; x=zzrun; f", "35da"],
    ["for i in 1 2; do $x a; x=zzrun; done", "35da"],
    ["trap '$x a' 0; x=zzrun", "35da"],
    ["x=zzrun sh -c '$x a'", "35da"],
    ["x=zzrun eval '$x a'", "35da"],
    ["env x=zzrun sh -c '$x a'", "35da"],
    ["x=zzrun; y=$x; $y a", "35da"],
    ["x=:; sh -c '$x zzrun a'", "35da"],
    ["x=zzrun; ${x:-:} a", "35da"],
    ["x=zzrun; ${x+$x} a", "35da"],
    [
      "for n in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 a; do [ $n = a ] && zzrun $n; done",
      "35da",
    ],
    [
      'a=q0; b=q0; a=q1; b=q1; a=q2; b=q2; a=q3; b=q3; a=q4; b=q4; a=q5; b=q5; a=q6; b=q6; a=q7; b=q7; f() { eval "$a$b a"; }; a=zz; b=run; f; a=q8; b=q8',
      "35da",
    ],
    [
      'a=q0; b=q0; a=q1; b=q1; a=q2; b=q2; a=q3; b=q3; a=q4; b=q4; a=q5; b=q5; a=q6; b=q6; a=q7; b=q7; f() { sh -c "$a$b a"; }; a=zz; b=run; f; a=q8; b=q8',
      "35da",
    ],
  ],
  "each way a variable is set": [
    ["export x=zzrun; $x a", "35da"],
    [": ${x=zzrun}; $x a", "35da"],
    ["printf -vx zzrun; $x a", "35"],
    ["read -ax <<<zzrun; $x a", "35"],
    ["x=zzrun; declare -n r=x; $r a", "5"],
    ["x=zzrun,a; eval IFS=,; $x", "35da"],
    ["x=zzrun; x[1]=:; $x a", "35da"],
    ["x=(zzrun); $x a", "35"],
    ["declare -a x=(zzrun); $x a", "35"],
    ["x=zz; x+=run; $x a", "35"],
    ["set -- zzrun; for x do $x a; done", "35da"],
    ["set -- zzrun; $1 a", "35da"],
    [": zzrun; $_ a", "35"],
    ["f() { $1 a; }; f zzrun", "35da"],
    ["y=a; zzrun ${n:-$y}", "35da"],
    ["y=a; : ${n:=$y}; zzrun $n", "35da"],
    ['y=b; y=a; zzrun "${n:-"$y"}"', "35da"],
    ["n+=a; zzrun $n", { "zzrun a": "35", zzrun: "da" }],
    ["n=; n+=a; zzrun $n", { "zzrun a": "35", zzrun: "da" }],
    ["n=b || n=a; n+=a; zzrun $n", { "zzrun ba": "35", "zzrun b": "da" }],
    ["[ ] && n=b; n+=a; zzrun $n", { "zzrun a": "35", zzrun: "da" }],
    ["declare n=b; declare n+=a; zzrun $n", { "zzrun ba": "35", zzrun: "da" }],
    ["n=b; export n+=a; zzrun $n", { "zzrun ba": "35" }],
    ["n=-r; [ ] && n+=f; n+=v; zzrun $n a", { "zzrun -rv a": "35", "zzrun -r a": "da" }],
    ["n=b; [ ] && n=c; declare n+=a; zzrun $n", { "zzrun ba": "35", "zzrun b": "da" }],
    ["n+=a; n+=a; zzrun $n", { "zzrun aa": "35", zzrun: "da" }],
    ["f() { for n; do zzrun $n; done; }; f a", "35da"],
    ["set -- b a; for n do zzrun $n; done", { "zzrun b": "35da", "zzrun a": "35da" }],
    ["sh -c 'for n\ndo zzrun $n; done' s a", "35da"],
  ],
  "an alias": [
    ["alias q=zzrun\nq a", "35da"],
    ["alias q='time ' r=zzrun\nq r a", "35"],
    ["alias q='zzrun a;'\nq", "35da"],
    ["alias a='echo '\nalias b=';zzrun'\na b a", "35da"],
    [
      `alias ${Array.from({ length: 64 }, (_, n) => `x=:${n}`).join(" ")}\nalias x=zzrun\nx a`,
      "35da",
    ],
    ['hash -p"${PATH%%:*}/zzrun" q; q a', "35"],
  ],
  "quoted text bash evaluates": [
    ["test -v 'a[$(zzrun a)]'", "5"],
    ["let 'a[$(zzrun a)]'", "35"],
    ["x='a[$(zzrun a)]'; ((x))", "35"],
    ["declare -a A='($(zzrun a))'", "35"],
    [": $((a[\\$(zzrun a)]))", "3"],
    [": ${A['$(zzrun a)']}", "5"],
    ["x='$(zzrun a)'; : ${x@P}", "5"],
    ["PS4='$(zzrun a)'; set -x; :", "35"],
    ["ENV='$(zzrun a)' sh -ic :", "35da"],
    ["x='$(zzrun a)'; eval : $x", "35da"],
    ["env 'BASH_FUNC_q%%=() { zzrun a; }' bash -c q", "35d"],
    ["x='($(zzrun a))'; declare -a A=\"$x\"", "35"],
    ["for x in '($(zzrun a))'; do declare -a A=\"$x\"; done", "35"],
    ["x='$(zzrun a)'; let \"a[$x]=1\"", "35"],
    ["x='$(zzrun a)'; read \"a[$x]\" <<<b", "35"],
    ["x='$(zzrun a)'; declare \"a[$x]=1\"", "35"],
    ["x='$(zzrun a)'; printf -v \"a[$x]\" b", "5"],
    ["x='$(zzrun a)'; test -v \"a[$x]\"", "5"],
    ["x='$(zzrun a)'; : $((a[$x]))", "3"],
    ["x='$(zzrun a)'; y=\"a[$x]\"; : $((y))", "35"],
    ["x='$(zzrun a)'; [[ a[$x] -eq 1 ]]", "3"],
    ["for x in '$(zzrun a)'; do : $((a[$x])); done", "3"],
    ["sh -c ': $((a[$1]))' sh '$(zzrun a)'", "3"],
    ["x='`zzrun a`'; : $((a[$x]))", "3"],
    ["x='$(y='\\''$(zzrun a)'\\''; let \"a[$y]\")'; let \"a[$x]\"", "35"],
    ["x='$(zzrun a)'; y=\"a[$x]\"; echo ${!y}", "35"],
    ["x='$(zzrun a)'; a[b[$x]]=1", "3"],
    ["x='$(zzrun a)'; echo ${a[b[$x]]}", "3"],
    ["x='$(zzrun a)'; echo ${PATH:b[$x]}", "3"],
    ["x='$(zzrun a)'; a=([b[$x]]=1)", "35"],
    ["x='a[$(zzrun a)]'; let x", "35"],
    ["x='a[$(zzrun a)]'; for ((i=x; 0; )); do :; done", "35"],
    ["x='a[$(zzrun a)]'; declare -i n; n=x", "35"],
    ["x='a[$(zzrun a)]'; echo ${a[x]}", "35"],
    ["x='a[$(zzrun a)]'; echo ${b[x]:-c}", "35"],
    ["x='$(zzrun a)'; y=\"a[$x]\"; let y", "35"],
    ["x='$(zzrun a)'; y=\"a[$x]\"; declare -i n=y", "35"],
    ["x='$(zzrun a)'; y=\"a[$x]\"; echo ${a[y]}", "35"],
    ["x='$(zzrun a)'; y=\"a[$x]\"; for ((i=y; 0; )); do :; done", "35"],
    ["x='$(zzrun a)'; y=\"a[$x]\"; a=(b); echo ${#a[y]}", "35"],
    ["x='$(zzrun a)'; a=(b); echo ${#a[b[$x]]}", "3"],
    ["x='$(zzrun a)'; y=\"a[$x]\"; echo ${a[y+1]}", "35"],
  ],
  "a `$` and the line break after it": [
    [': "$\\\n(zzrun a)"', "35da"],
    ["x=zzrun; $\\\n{x} a", "35da"],
    ["$\\\n'zzrun' a", "35a"],
    ['$\\\n"zzrun" a', "35"],
  ],
  "where a `${…}` or a `$(…)` ends": [
    [': "${E:-\'}"; zzrun a; : "${E:-\'}"', "5da"],
    [": ${E:-{}; zzrun a; : }", "35da"],
    [': "${E:-{}"; zzrun a; : "}"', "35da"],
    [": ${E:-$(zzrun a)}", "35da"],
    [': ${E:-"}"}; zzrun a', "35da"],
    [": $(: ')'; zzrun a)", "35da"],
    [": $(: #)\nzzrun a)", "35da"],
    ['"${E:-zzrun}" a', "35da"],
    [': "${E:-\'"\'}"; zzrun a #"', "3"],
    [': "${E#\'"\'}"; zzrun a #"', "35da"],
    [': "${E:-\'"\'}"; zzrun a\n: "\'"\'}"', "3"],
    [': "${E#\'"\'}"; {q}>f zzrun a\n: "\'"\'}"', "5"],
  ],
  "what `$\"…\"` and `$'…'` hold": [
    ['$"zzrun" a', "35"],
    ["$'zzrun' a", "35a"],
    ["$'zz\\x72un' a", "35a"],
    ["$'zz\\162un' a", "35a"],
    ["$'zz\\562un' a", "35"],
    ["$'zz\\u0072un' a", "5"],
    ["$'zz\\x{72}un' a", "35"],
    ["$'zzrun\\0x' a", "35"],
    ["$'a\\'b' $(zzrun a)", "35a"],
    ["$'zz\\0run' a", "a"],
  ],
  "a brace list": [
    ["{zzrun,a}", "35"],
    ["{zzrun,{a,b}}", { "zzrun a b": "35" }],
    ["zz{run,} a", { "zzrun zz a": "35" }],
    ["{zzru,x}{n,} a", { "zzrun zzru xn x a": "35" }],
    ["x=zzrun; {$x,a}", "35"],
    ["zzr{u..u}n a", "35"],
  ],
  "a backtick's escapes": [
    [": `zz\\\\run a`", "35da"],
    [': "`eval \\"zzrun a\\"`"', "35da"],
    [": `: \\`zzrun a\\``", "35da"],
    [': "`zz\\"run\\" a`"', "35da"],
  ],
  "`env` and its variables": [
    ["env 1=1 zzrun a", "35da"],
    ["env 'A B=1' zzrun a", "35da"],
    ["env -S 'zzrun a'", "35d"],
    ["env -S A=1 1=1 zzrun a", "35d"],
    ["env -S '' 1=1 zzrun a", "35d"],
    ["env -u $(:) B zzrun a", "35da"],
    ["env -a k zzrun a", "5d"],
    ["env -S{zzrun,b} c", { "zzrun -Sb c": "35" }],
    ["env -S zzrun -S b", { "zzrun -S b": "35d" }],
    ["env -S 'zzrun a' -i", { "zzrun a -i": "35d" }],
    ["env --argv0 k zzrun a", "5d"],
    ["env --uns X zzrun a", "5da"],
    ["env -S '-u X zzrun a'", "35d"],
    ["env -S 'zzrun\\_a'", "35d"],
    ["env -S '${ZZ}zzrun a'", "35d"],
    ["env -S '-S \"zzrun a\"'", "35d"],
    ["env -- X=1 zzrun a", "35da"],
    ['env -i -- PATH="$PATH" LOG="$LOG" N="$N" zzrun a', "35da"],
    ["env -S '\"zz\"run a # b'", "35d"],
    ["env -S 'A=1\\_zzrun\\_a'", "35d"],
    // A blank its text spells is part of the word it stands in.
    ["env -S '-u X\\tb zzrun a'", "35d"],
    ["env -S '-u X\\nb zzrun a'", "35d"],
    ["env -S 'zzrun a\\tb'", { "zzrun a\tb": "35d" }],
    ["env -S '\"A B\"=1 zzrun a'", "35d"],
    // Each word after the text is one, whatever it holds.
    ["env -S 'bash -c' 'zzrun a'", "35d"],
    ["env -S 'bash -c' 'A=1 zzrun $1' b a", { "zzrun a": "35d" }],
    ['env -S \'env -i PATH="${PATH}" LOG="${LOG}" N="${N}" bash -c\' \'zzrun a\'', "35d"],
    ["env -S '-u X' 'A=b c' zzrun a", "35d"],
    ["env -S '-u X' 'A=b;c' zzrun a", "35d"],
    ["env -S '-u X' \"A='\" zzrun a", "35d"],
    ["env -S '-u X' 'A=#' zzrun a", "35d"],
    ["env -S '-u X' zzrun 'a b'", { "zzrun a b": "35d" }],
    ["env -S -u 'X b' zzrun a", "35d"],
    ["env -S -u '{b,c}' zzrun a", "35d"],
    ["env -S A=1 'B=b c' zzrun a", "35d"],
    ["env -S '' 'A=b c' zzrun a", "35d"],
    ["b='c d'; env -S -u '$b' zzrun a", "35d"],
    ["env -S 'zzrun \"a\\_b\"'", { "zzrun a b": "35d" }],
    // It ends a word at the blanks of ASCII only,
    ["env -S '-u X\u00a0y zzrun a'", "35d"],
    // and behind a setting a word with a `=` is one more, whatever it starts with.
    ["env A=1 -x=u zzrun a", "35da"],
    ["env -S 'A=1 -x=u zzrun a'", "35d"],
    ["env A=1 --= -o=C zzrun a", "35da"],
  ],
  "more nesting or wrappers than are read": [
    [
      "command command command command command command command command command command command command command command command command command zzrun a",
      "35da",
    ],
    ["eval eval eval eval eval zzrun a", "35da"],
    [": $(: $(: $(: $(: $(zzrun a)))))", "35da"],
  ],
  "the end of a line": [
    ["zzrun\\", { zzrun: "3" }],
    ["zzrun a\\\n", "35da"],
  ],
  "the words of a program": [
    ["set -- b; zzrun $1", { "zzrun b": "35da" }],
    ['set -- b c; zzrun "$@"', { "zzrun b c": "35da" }],
    ["f() { zzrun $1; }; f b", { "zzrun b": "35da" }],
    ["x=b; (x=c); zzrun $x", { "zzrun b": "35da" }],
    ["x=(b); zzrun $x", { "zzrun b": "35" }],
    ["sh -c 'zzrun $0' b", { "zzrun b": "35da" }],
    ["zzrun ${E:-b}", { "zzrun b": "35da" }],
    ["zzrun 10>f b", { "zzrun b": "35a", "zzrun 10 b": "d" }],
    ["zzrun {b,c}", { "zzrun b c": "35", "zzrun {b,c}": "da" }],
    ["for i in b; do zzrun $i; done", { "zzrun b": "35da" }],
    ["zzrun >f b", { "zzrun b": "35da" }],
    ["zzrun 2>&- b", { "zzrun b": "35da" }],
    ["x=b; zzrun ${x:-c}", { "zzrun b": "35da" }],
    ["sh -c 'zzrun $1 c' sh b", { "zzrun b c": "35da" }],
  ],
  "a line every shell reads alike": [
    ["zzrun a", "35da"],
    ["A=1 zzrun a", "35da"],
    ["2>f zzrun a", "35da"],
    [": && zzrun a", "35da"],
    [": | zzrun a", "35da"],
    ["(zzrun a)", "35da"],
    ["{ zzrun a; }", "35da"],
    ["! zzrun a", "35da"],
    ["sh -c 'zzrun a'", "35da"],
    ["eval 'zzrun a'", "35da"],
    [": $(zzrun a)", "35da"],
    [": `zzrun a`", "35da"],
    ["zz'run' a", "35da"],
    ['"zzrun" a', "35da"],
    ["z\\zrun a", "35da"],
    ["f() { zzrun a; }; f", "35da"],
    ["sh <<E\nzzrun a\nE", "35da"],
    ["sh <<<'zzrun a'", "35"],
    ["echo zzrun a | sh", "35da"],
    ["x=zzrun; $x a", "35da"],
  ],
  "a shell's options and its script": [
    ["sh -oc errexit 'zzrun a'", "35da"],
    ["sh -c -o errexit 'zzrun a'", "35da"],
    ["sh -c -- 'zzrun a'", "35da"],
    ["sh -c '$1 a' sh zzrun", "35da"],
    ["sh -c '$0 a' zzrun", "35da"],
    ["sh `:` <<<'zzrun a'", "35"],
    ["echo zzrun a | sh $(:)", "35da"],
    ["sh $(:) -c 'zzrun a'", "35da"],
    ["bash <(echo zzrun a)", "5"],
    ["bash <(echo zzrun a) x", "5"],
    ["sh -c '. \"$0\"' <(echo zzrun a)", "5a"],
    ["sh < <(echo zzrun a)", "5a"],
    ["SHELL=sh; $SHELL -c 'zzrun a'", "35da"],
    ["$SHELL -c 'zzrun a'", "35d"],
    ["dash -c 'sh -c '\\''$\"zzrun\" a'\\'", "35"],
    ["bash -c 'sh -c '\\'': &>f zzrun a'\\'", "d"],
    ["dash -c 'BASH_ENV='\\''$(x=(1) zzrun a)'\\'' bash -c :'", "35d"],
    ["bash -login -c 'zzrun a'", "3"],
    ["bash -posix -c 'zzrun a'", "35d"],
    ["bash -noprofile -norc -c 'zzrun a'", "35d"],
    ["bash -rcfile f -c 'zzrun a'", "35d"],
    ["bash -init-file f -c 'zzrun a'", "35d"],
    ["sh -posix -c 'zzrun a'", "35"],
    ["echo zzrun a | bash -norc", "35d"],
    ["echo zzrun a | sh -posix", "35d"],
    ["bash -norc <<<'zzrun a'", "35"],
    ["sudo() { \"$@\"; }; sudo bash -norc -c 'zzrun a'", "35d"],
    ["env -S 'bash -norc -c \"zzrun a\"'", "35d"],
    ["echo 'zzrun a' | xargs -I% bash -norc -c %", "35d"],
    ["exec -a x bash -norc -c 'zzrun a'", "35"],
    ["bash -Oc extglob 'zzrun a'", "35d"],
    ["bash +O extglob -c 'zzrun a'", "35d"],
    ["bash -norc -s <<<'zzrun a'", "35"],
    ["sh -posix errexit -c 'zzrun a'", "d"],
    ["sh +c 'zzrun a'", "35da"],
    ["bash +ec 'zzrun a'", "35d"],
    ["bash -e +c 'zzrun a'", "35d"],
    ["echo zzrun a | bash +s x", "35d"],
    ["bash +s x <<<'zzrun a'", "35"],
  ],
  "a home or a directory at the start of a word": [
    ["HOME=zzrun; ~ a", "35da"],
    ["PWD=zzrun; ~+ a", "35"],
    ["OLDPWD=zzrun; ~- a", "35"],
    ["HOME=zzrun; x=~; $x a", "35da"],
    ["HOME=zzrun; ${n:-~} a", "35da"],
    ["HOME=zzrun; env ~ a", "35da"],
    ["HOME=zzrun sh -c '~ a'", "35da"],
    ["HOME=zzrun; export x=~; $x a", "35da"],
    ["HOME=a; zzrun ~", "35da"],
    ["HOME=a; zzrun ${n:-~}", "35da"],
  ],
  "a list gives its first word": [
    ["x=({zzrun,b}); $x a", "35"],
    ["y=; x=($y zzrun); $x a", "35"],
    ["y='zzrun b'; x=($y); $x a", "35"],
    ["x=(); x=(zzrun b); $x a", "35"],
    ["declare -a x='(zzrun b)'; $x a", "35"],
    ["declare -a 'x=(zzrun b)'; $x a", "35"],
    ["typeset -l x=ZZRUN; $x a", "5"],
    ["f() { x=($y); $x a; }; y=zzrun; f", "35"],
  ],
  "a wrapper's options": [
    ["nice --adj 5 zzrun a", "5d"],
    ["timeout --kill 1 5 zzrun a", "5d"],
    ["timeout --sig KILL 5 zzrun a", "5d"],
    ["stdbuf --out L zzrun a", "5d"],
  ],
  "a prompt": [["for PS4 in '$(zzrun a)'; do set -x; :; done", "35"]],
  "a word that is reserved in some places, or in some shells": [
    ["case case in case ) :;; esac; zzrun a", "35da"],
    ["case a in b | case) :;; esac; zzrun a", "35da"],
    ["echo $(case esac in (esac) zzrun a;; esac)", "3da"],
    ["case x in for|x) zzrun a;; esac", "35da"],
    ["case time in time) zzrun a;; esac", "35da"],
    ["case x in\nesac; zzrun a", "35da"],
    ["case x\nin x) zzrun a;; esac", "35da"],
    ["time case a in b; zzrun a", "da"],
    ["coproc case a in b; zzrun a", "3da"],
    ["select x case a in b; zzrun a", "da"],
    ["function a case x in x; zzrun a", "d"],
    ["time -p case a in b; zzrun a", "5da"],
    ["bash -c 'time -p zzrun a'", "35d"],
    ["if time zzrun a; then :; fi", "5"],
    ["case x in (case) :;; (x) zzrun a;; esac", "35da"],
    ["case x in\n# c\nx) zzrun a;; esac", "35da"],
    ["case x in x) case y in case) :;; y) zzrun a;; esac;; esac", "35da"],
    ["for x in case; do case $x in case) zzrun a;; esac; done", "35da"],
    ["function time { zzrun a; }; \\time", "35a"],
    ["time() { zzrun a; }; \\time", "da"],
    ["{ case x in x) zzrun a; esac }", "35da"],
    ["case x in x) zzrun a;& y) :;; esac", "5"],
    ["case x in [[) :;; esac; zzrun a", "35da"],
    ["case x in [[|x) zzrun a;; esac", "35da"],
    [': "$(case esac in (esac) zzrun a;; esac)"', "3da"],
    ["case x in time) :;; esac; zzrun a", "35da"],
    ["function f { $1 a; }; f zzrun", "35a"],
    ["case x in [[ ) :;; esac; zzrun a", "35da"],
  ],
  "the elements of a list": [
    ['a=(b c); zzrun "${a[@]}"', { "zzrun b c": "35" }],
    ["a=(b c); zzrun ${a[@]}", { "zzrun b c": "35" }],
    ['a=(b c); zzrun "${a[*]}"', { "zzrun b c": "35" }],
    ["a=(b c); zzrun ${a[1]}", { "zzrun c": "35" }],
    ["a=(b c); zzrun ${a[0]}", { "zzrun b": "35" }],
    ['a=(b c); for i in "${a[@]}"; do zzrun $i; done', { "zzrun b": "35", "zzrun c": "35" }],
    ['f() { zzrun "$@"; }; a=(b c); f "${a[@]}"', { "zzrun b c": "35" }],
    ['a=(b); a=("${a[@]}" c); zzrun "${a[@]}"', { "zzrun b c": "35" }],
    ['a=([1]=b [0]=c); zzrun "${a[@]}"', { "zzrun c b": "35" }],
    ["a=('b c' d); zzrun \"${a[@]}\"", { "zzrun b c d": "35" }],
    ['a=(zzrun a); "${a[@]}"', "35"],
    ['a=(b c); zzrun "x${a[@]}y"', { "zzrun xb cy": "35" }],
    ['a=(b c); set -- "${a[@]}"; zzrun $2', { "zzrun c": "35" }],
    ["d=a; f() { d=b; zzrun $d/; }; export -f f; bash -c f", { "zzrun b/": "35" }],
    ['a=("b;zzrun a"); eval "${a[*]}"', "35"],
    ["a=(b ';' zzrun a); eval \"${a[@]}\"", "35"],
    ["a=(b ';' zzrun a); eval ${a[*]}", "35"],
    ['a=(b); b=("${a[@]}" c); zzrun "${b[@]}"', { "zzrun b c": "35" }],
    ["a=(b c); zzrun ${a[$((0+1))]}", { "zzrun c": "35" }],
    ['cmd=($SUDO zzrun a); "${cmd[@]}"', "35"],
    ["a=($(echo x y) zzrun); ${a[2]} a", "35"],
    ["a=(*.log zzrun); ${a[1]} a", "35"],
    ["x=([i]=zzrun); $x a", "35"],
    ["n=0; a=([n++]=zzrun); $a a", "35"],
    ["a=([ 1 ]=zzrun); ${a[1]} a", "5"],
    ["a=(0 1 2 3 4 5 6 7 zzrun 9 10); ${a[010]} a", "35"],
    ["a=([5]=x); a+=(zzrun); ${a[6]} a", "35"],
    ["a=(x y z); unset 'a[1]'; a+=(zzrun); ${a[3]} a", "35"],
    ["a=(b c); mapfile -t -O 1 a <<<zzrun; ${a[1]} a", "5"],
    ['y=\'; zzrun a;\'; a=("${y%;}"); eval "echo ${a[0]}"', "35"],
    ["a=($(echo x zzrun)); ${a[1]} a", "35"],
    ["c=$(echo x zzrun); a=($c); ${a[1]} a", "35"],
    ["a=(x y zzrun); a=(${a[@]:1} b); ${a[1]} a", "35"],
    ["a=(x); for i in 1 2; do a+=(y); done; a+=(zzrun); ${a[3]} a", "35"],
    ["a=(x y); [ ] && a+=(z); a+=(zzrun); ${a[2]} a", "35"],
    ["declare -A a=([k]=zzrun); ${a[k]} a", "35"],
    ["read -a a <<<'x zzrun'; ${a[1]} a", "35"],
    ['a=(b c); n=a; printf -v "$n[1]" zzrun; ${a[1]} a', "5"],
    ["a=(b c); : ${a[2]:=zzrun}; ${a[2]} a", "35"],
    ["ab=(b c); read \"a\"'b' <<<zzrun; $ab a", "35"],
    ["a=(b c); f() { ${a[1]} a; }; a[1]=zzrun; f", "35"],
    ["a=(b # c\n zzrun); ${a[1]} a", "35"],
    ["a=('zzrun a'); sh <<<\"${a[0]}\"", "35"],
  ],
  "a variable split on an `IFS` the line sets": [
    ["IFS=,; a=b,c; (IFS=:; zzrun $a)", { "zzrun b,c": "35da" }],
    ["(IFS=,); a=b,c; zzrun $a", { "zzrun b,c": "35da" }],
  ],
  "the words of one call": [
    ['zzrun b "$@"', { "zzrun b": "35da" }],
    ['a=(); zzrun b "${a[@]}"', { "zzrun b": "35" }],
    ["f() { shift 2; zzrun $1; }; f b c d", { "zzrun d": "35da" }],
    ["f() { $1 a; }; f $(echo zzrun)", "35da"],
    ["zzrun $10", { "zzrun 0": "35da" }],
    ["set -- b; zzrun $10", { "zzrun b0": "35da" }],
    ["f() { shift 9; zzrun $1; }; f 1 2 3 4 5 6 7 8 9 b", { "zzrun b": "35da" }],
  ],
  "a line parsed again, with text only a run could tell": [["x='b; zzrun a'; sh <<<\"$x\"", "35"]],
  "a program set under another name": [
    ["BASH_ALIASES[g]='zzrun a'\ng", "5"],
    ["BASH_ALIASES=([g]='zzrun a')\ng", "5"],
    ["declare 'BASH_ALIASES[g]=zzrun a'\ng", "5"],
    ["read 'BASH_ALIASES[g]' <<<'zzrun a'\ng", "5"],
    ["declare -n r=BASH_ALIASES; r[g]='zzrun a'\ng", "5"],
    ['BASH_CMDS[g]="${PATH%%:*}/zzrun"; g a', "5"],
    ['BASH_CMDS=([g]="${PATH%%:*}/zzrun")\ng a', "5"],
    ["declare -n r=d; r=zzrun; $d a", "5"],
    ["declare -n r='BASH_ALIASES[g]'; r='zzrun a'\ng", "5"],
    ["f() { local -n r=d; r=zzrun; }; f; $d a", "5"],
    ["x=d; : ${!x:=zzrun}; $d a", "5"],
    ["x=d; : ${!x=zzrun}; $d a", "5"],
    [": ${BASH_ALIASES[g]:=zzrun a}\ng", "5"],
    ["alias \"$(echo g='zzrun a')\"\ng", "35da"],
    ['x=$(echo g=zzrun); alias "$x"\ng a', "35da"],
  ],
};
const ROWS = Object.entries(TABLE).flatMap(([rule, rows]) =>
  rows.map(([line, ran]) => ({
    rule,
    line,
    ran: typeof ran === "string" ? { "zzrun a": ran } : ran,
  })),
);

const decides = (rule: string, line: string, polarity: "allow" | "restrict"): boolean =>
  matchesPattern(compilePattern(`Bash(${rule})`), "Bash", { command: line }, { polarity });

/** Does a deny of exactly these words fire on the line? What a callback or `xargs -J` adds is not in the line. */
const denied = (words: string, line: string): boolean =>
  decides(words, line, "restrict") ||
  (/\b(?:compgen|mapfile|readarray) -.*C|xargs -J/.test(line) &&
    decides("zzrun **", line, "restrict"));

describe("a deny fires on what any of the shells runs", () => {
  for (const [rule, rows] of Object.entries(TABLE)) {
    test(rule, () => {
      for (const { line, ran } of ROWS.filter((row) => row.rule === rule)) {
        const unread = Object.keys(ran).filter((words) => !denied(words, line));
        expect({ line, unread }).toEqual({ line, unread: [] });
      }
      expect(rows.length).toBeGreaterThan(0);
    });
  }

  test("a program named by where it is, as a file system folds it, or after a quote never closed", () => {
    const LINES: ReadonlyArray<readonly [string, string]> = [
      ["/opt/zzrun **", "hash -p /opt/zzrun q; q a"],
      ["zzrun **", "env - zzrun a"],
      ["zzrun **", "ash -c 'function f { $1 a; }; f zzrun'"],
      ["zzrun **", 'echo "x; zzrun a'],
      ["zzrun **", "\u017fh -c 'zzrun a'"],
      ["**zzrun**", "sh <&3 3<<<'zzrun a'"],
    ];
    for (const [rule, line] of LINES) {
      expect({ line, fires: decides(rule, line, "restrict") }).toEqual({ line, fires: true });
    }
    const command: OperativeValue = { kind: "command", canonical: ["\u017fh -c x"], shell: true };
    const fires = matchesPattern(
      compilePattern("Bash(sh -c *)"),
      "Bash",
      {},
      {
        polarity: "restrict",
        operativeValues: [command],
      },
    );
    expect(fires).toBe(true);
  });

  test("also when it is handed to that one shell by name, for a rule and for a gate's words", () => {
    const SHELL_OF = { "3": "bash", "5": "bash", d: "dash", a: "ash" };
    const RESERVED = /reserved|inside a substitution/;
    for (const { rule, line: inner, ran } of ROWS) {
      const by = Object.values(ran).join("");
      for (const [key, shell] of Object.entries(SHELL_OF)) {
        if (!by.includes(key)) continue;
        const line = `${shell} -c ${quoted(inner)}`;
        expect({ line, fires: decides("zzrun**", line, "restrict") }).toEqual({
          line,
          fires: true,
        });
        if (!RESERVED.test(rule)) continue;
        const found = shellProgramWords(line).commands.some(({ words }) => words.includes("zzrun"));
        expect({ line, found }).toEqual({ line, found: true });
      }
    }
    // Slow by construction: each line of the table is read for every shell that runs it.
  }, 20_000);

  test("a word behind an alias's text is an alias again, and one in a line it runs", () => {
    for (const line of [
      // Measured in bash 3.2 and dash.
      "alias a='X=1'\na a zzrun b",
      "alias a='X=1;'\nalias c='a'\nc a zzrun b",
      "alias a='c '\nalias c='X=1 '\na a zzrun b",
      "alias a='[ ] || eval \"$x\"'\nx='alias a=zzrun; eval \"a b\"'\na",
      "alias a='c d'\nalias c='a; zzrun b;'\na",
      "alias a='X=1'\nalias c='a zzrun b'\na c",
      // The same text, inside the alias's own and then in a line of its own.
      "alias a='a b'; alias a=zzrun\na; eval 'a b '",
    ]) {
      expect({ line, fires: decides("zzrun **", line, "restrict") }).toEqual({ line, fires: true });
    }
  });

  test("what is added to a variable is added once", () => {
    const line = "n=; n+=a; zzrun $n";
    expect(decides("zzrun a", line, "restrict")).toBe(true);
    expect(decides("zzrun aa", line, "restrict")).toBe(false);
  });

  test("wherever the commands written in the line name it", () => {
    for (const { line } of ROWS) {
      const { spellings, unknownProgram } = shellRestrictReading(line);
      if (unknownProgram !== undefined) continue;
      const read = new Set([...spellings, line.trim()]);
      const unread = readShellLine(line).commands.filter((command) => !read.has(command));
      expect({ line, unread }).toEqual({ line, unread: [] });
    }
  });

  test("every deny does where the text as written shows no program", () => {
    for (const line of [
      "files=(*.ts); a",
      "a=($(b) c); d",
      'a=("${b%c}"); d',
      'a=(b c); "${a[@]}"',
      "a=(b c); sh <<<${a[1]}",
      "a=([5]=x); a+=(sec); : > ${a[6]}ret",
      "case $x in a) b;; *) c;; esac",
      "v='$(b)'; env \\$v",
      "echo $((2*3))",
      'f() { "$@"; }; f a',
      "x=${y:-a}; $x",
      "export x=${y:-a}; $x",
      "read x; \\$x",
      'IFS=,; "$a" b',
      "a | bash -posix f",
      "a <<#E | sh",
      "a | sh <>$(b)",
      ". /dev/stdin <f",
      // What `read` and `mapfile` fill with no name of their own.
      'REPLY=x; while read -r; do "$REPLY" a; done <f',
      'while read -r; do files+=("$REPLY"); done',
      "MAPFILE=x; mapfile -t <f; $MAPFILE a",
      "MAPFILE=x; readarray -t b <f; $MAPFILE a",
      // Only what is on its first descriptor is a shell's input.
      "a=($X | sh 3<f)",
      "a=($X | sh <<<)",
      'x=$(b); sh <<<"$x"',
      'x=$(b); [ ] && x=a; sh <<<"$x"',
      "a=($U q); a[$(i)]=y; sh <<<$a",
      "a=($U); bash -s <<<${a[1]}",
      // An option written with one dash takes the word after it, and the pipe is the script.
      "a | sh -init-file f",
      // A line in a variable, split where an IFS the line sets says.
      "IFS=,; c='a,b'; eval $c",
      "IFS=,; c='a;,b,c'; eval d $c",
      "IFS=,; c='a,-l'; sh -c $c",
      "IFS=,; c='-c,a b'; bash -e $c",
      "IFS=,; c='a b,EXIT'; trap $c",
      "IFS=,; c='-u,A,b'; env $c zz2",
      // Every word counts where a wrapper has nothing else to run, or a builtin runs one.
      "IFS=,; c='-u,A,b'; env $c",
      "IFS=,; c='-n,5,b'; nice $c",
      "IFS=,; c='-t,b'; xargs $c",
      "IFS=,; c='k,b'; exec -a $c",
      "IFS=,; c='-x,b'; jobs $c",
      "IFS=,; c='-C,b'; mapfile $c",
      // An option's own word is not the script.
      "IFS=,; c='-c,a b'; bash -o pipefail $c",
      "IFS=,; c='-c,a b'; bash -oe pipefail $c",
      "IFS=,; c='-l,a b'; bash -o pipefail -c $c",
      "IFS=,; c='-c,a b'; bash -O extglob $c",
      "IFS=,; c='-c,a b'; bash --rcfile f $c",
      "IFS=,; c='-c,a b'; bash -init-file f $c",
      "IFS=,; c='-c,a b'; bash -s $c",
      // The same for whatever takes a script, or code in an argument.
      "IFS=,; c='-c,a'; python3 $c",
      "IFS=,; c='-e,a'; node $c",
      "IFS=,; c='-c,a'; python3 -W ignore $c",
      "IFS=,; c='-e,a'; node -r ./b $c",
      "IFS=,; c='./a,b'; . $c",
      "IFS=,; c='./a,b'; source $c",
      // Whatever sets the IFS, for as long as it holds.
      "export IFS=,; c='-u,A,b'; env $c",
      "IFS=, :; c='-u,A,b'; env $c",
      "f() { IFS=, local x; c='-u,A,b'; env $c; }",
      "IFS=, eval 'c=-u,A,b; env $c'",
      "f() { env $c; }; c='-u,A,b'; IFS=, f",
      "alias q='env $c'\nc='-u,A,b'; IFS=, q",
      "c='-u,A,b'; IFS=, \"$x\"; env $c",
      "IFS=$(a); c='-u,A,b'; env $c",
      "IFS=$(printf .); c='-u.A.b'; env $c",
      "IFS=$(printf /); c='-u/A/b'; env $c",
      "IFS=$(echo -en ',\\n'); c='-u,A,b'; env $c",
      "IFS=$(printf '\\x2c'); c='-u,A,b'; env $c",
      // Nor one whose escapes are no escapes to the shell, or are signs of their own,
      "IFS=$(printf \\n); c='-u,A,b'; env $c",
      // Versions of `env` differ on a second `-S`, wherever it stands before the program,
      "env -S b -S c",
      "env -S b --split-string=c",
      "env -S b -vS c",
      "env -S b A=1 -S c",
      "env -S b -u X -Sc",
      "env -S b --unset X -Sc",
      "env -Sb -Sc",
      "env '-S-S b' c",
      "env -S '-u X' -S b c",
      "env -S '-u' X -S b c",
      // as the value of another option,
      "env -u '-Sb c' d",
      "env -C '-S/ b' c",
      "env -u -Sx -S 'b c' d",
      "env -a '-Sb c' d",
      // and on one spelled another way, or behind an option cut short.
      "env -iS b c",
      "env -iSb c",
      "env --split b c",
      "env --split=b c",
      "env --unse A -S b c",
      // Some read no option behind a setting, or behind a `-`.
      "env A=1 '-SB=1 b' c",
      "env A=1 --split-string=b c",
      "env - --split-string=b c",
      "sudo env -iS b c",
      // Some go on after a comment, at the next line.
      "env -S '#b\nc d' e",
      // and some join two lines a backslash stands between.
      "env -S '-u X \\\nb c'",
      "env -S '-i b\\\nc d'",
      // One with no long options reads those that start with `--` letter by letter,
      "env --P /x b",
      "env --C / b",
      "env --iu X b",
      `env --S"'b' c"`,
      // and a variable the text names may be the program, no word at all, or an option's value.
      "env -S 'A=1 ${X} b c'",
      "env -S 'A=1 ${X}b c'",
      "env -S '-u ${X} b c'",
      "env -S '-u${X} b c d'",
      "env -S '-${X} b c'",
      "env -S '${X}=1 b c'",
      // What only a run could tell stays so: as a program behind the text,
      "alias q='env -S nice'\nq ./b* c",
      "env -S '-u X' 'A=b #' $(a) b",
      "x=$(a); env -S '-u X' 'A=b #' $x b",
      "env -S '-u X' 'A=b #' ./b* c",
      "env -S sudo -p 'a #' $(b) c",
      "env -S '-u X' \"A='\" $(a) \"B='\" c",
      "env -S sudo -p '#' <(a) c",
      // and as the text.
      "alias q='env -S'\nq \"$(a) b\"",
      "alias q='env -S'\nx=$(a); q \"$x b\"",
      "alias q='env -S'\nq \"b$(a) c\"",
      "alias q='env -S'\nq \"A=$(a) b\"",
      "alias q='env -S'\nq \"nice $(a) b\"",
      'HOME=$(a); env -S ~/"b c"',
      "env -S <(a)",
      "env -S >(a)",
      'env -S "A=`a` b"',
      // An xargs may put any part of one in.
      "echo b | xargs -I% env -S '% c' d",
      "echo b | xargs -I% env -S '-u X' % d",
      "echo b | xargs env -S 'sh -c'",
      "IFS=$(printf '\\n'),; c='-u,A,b'; env $c",
      `IFS=$(echo "\\n"); c='-u\\A\\b'; env $c`,
      `IFS=$(echo -E "\\n"); c='-u\\A\\b'; env $c`,
      "IFS=$(printf '\\a'); c='-u\x07A\x07b'; env $c",
      // or the options an `sh` whose echo knows none prints too,
      `IFS=$(echo -en "\\n\\b"); c='-u-A-b'; env $c`,
      `IFS=$(echo -en "\\n\\b"); c='x=1erme-rfe/x'; env $c`,
      // or one a command the line defines prints, wherever it defines it.
      "printf() { echo ,; }; IFS=$(printf '\\n'); c='-u,A,b'; env $c",
      "f() { IFS=$(printf '\\n'); }; printf() { echo ,; }; f; c='-u,A,b'; env $c",
      "alias printf='echo ,'\nIFS=$(printf '\\n'); c='-u,A,b'; env $c",
      // A shell can be handed such a command in its environment,
      `env 'BASH_FUNC_printf%%=() { echo ,; }' bash -c "IFS=\\$(printf '\\n'); c='-u,A,b'; env \\$c"`,
      `env 'BASH_FUNC_printf()=() { echo ,; }' bash -c "IFS=\\$(printf '\\n'); c='-u,A,b'; env \\$c"`,
      `env 'BASH_FUNC_echo%%=() { printf ,; }' bash -c "IFS=\\$(echo -e '\\n'); c='x=1,A,b'; env \\$c"`,
      // under a name only a run could tell, too.
      `n=$(a); env "BASH_FUNC_$n%%=() { echo ,; }" bash -c "IFS=\\$(printf '\\n'); c='-u,A,b'; env \\$c"`,
      "IFS=\"$IFS,\"; c='-u,A,b'; env $c",
      "IFS=$',\\n'; c='-u,A,b'; env $c",
      "old=$IFS; IFS=,; c='-u,A,b'; env $c; IFS=$old",
      "IFS=,; c='-u A b'; env $c d",
      `IFS=${"a".repeat(80)},; c='-u,A,b'; env $c`,
    ]) {
      expect({ line, fires: decides("zz", line, "restrict") }).toEqual({ line, fires: true });
    }
    // And a named one on the text last written for a variable, however it is quoted.
    for (const [rule, line] of [
      ["rm b", "v=rm; \\$v b"],
      // Behind the text of an `env -S`, on a word only a run could tell as it stands.
      ["rm -rf /*", "env -S 'rm\\_-rf' /*"],
      ["rm -rf /etc/**", "env -S 'rm\\_-rf' /etc/$(echo x)"],
      ["rm **$x", "alias q='env -S rm'\nq \"a b\" $x"],
      ["rm **", 'v=rm; sh <<<"\\$v b" <f'],
      ["zzrun **", "{zzrun,}"],
      ["a b", "sudo -R xargs -t {a,b}"],
      ["rm /", "d=(a b); rm $d/"],
      ["rm b", 'd=(a c); eval "$d rm b"'],
      ["sh **", "sudo -R sh <<<'$v'"],
      // Each line has what it sets itself, and what the line around it does.
      ["zzrun -r /b", "a=($U); make a=x; zzrun -r $a/b"],
      ["zzrun -r /b", "a=($U); env a=x ls; zzrun -r $a/b"],
      ["zzrun -r /b", "a=($U); echo $(a=x); zzrun -r $a/b"],
      ["zzrun -r /b", "a=($U); sh -c 'a=x'; eval 'zzrun -r $a/b'"],
      ["zzrun -r /b", "a=($U); echo $(a=x) $(zzrun -r $a/b)"],
      ["zzrun -r /b", 'a=($U); sh -c "a=x; zzrun -r $a/b"'],
      ["zzrun -r /b", 'a=($U); sh <<<"zzrun -r $a/b"'],
      ["zzrun -r /b", 'a=($U); sh <<<"a=x; zzrun -r $a/b"'],
      ["zzrun -r /b", "eval 'a=($U); eval \"zzrun -r \\$a/b\"'"],
      ["zzrun -r /b", "a=($U); b=$a; zzrun -r $b/b"],
      ["zzrun $a/", "a=$(c); b=($U); zzrun $a/$b"],
      ["zzrun $a/", "a=c; read a; b=($U); zzrun $a/$b"],
      ["zzrun $a/", "a=c; unset a; b=($U); zzrun $a/$b"],
      ["zzrun $b/", "a=$(c); b=$a; d=($U); zzrun $b/$d"],
      ["- a", "env - a"],
      ["-- a", "eval -- a"],
      ["zzrun $a/", "a=c; a+=d; b=($U); zzrun $a/$b"],
      ["zzrun $a/", "a=c; printf -v a d; b=($U); zzrun $a/$b"],
      ["zzrun $a/", "a=c; getopts x a; b=($U); zzrun $a/$b"],
      ["zzrun $a/", "a=c; for a in d; do b=($U); zzrun $a/$b; done"],
      ["zzrun x/", "command export a=x; b=($U); zzrun $a/$b"],
      ["zzrun -r /b", "a=($U); b=({zzrun,-r,$a/b})"],
      ["zzrun a", "b=($'zzrun' a)"],
      ["zzrun b", "a=($\"zzrun\" $'b')"],
      // One that adds to an element leaves the rest of the variable as it was.
      ["zzrun -r /b", "a=($U); a[1]+=y; zzrun -r $a/b"],
      ["zzrun -r /b", "a=($U); declare a[1]+=y; zzrun -r $a/b"],
      ["zzrun $a/", "a=c; a[$(i)]=y; b=($U); zzrun $a/$b"],
      ["zzrun $a/", "a=c; export a[$(i)]=y; b=($U); zzrun $a/$b"],
      ["zzrun $a/", "a=c; a=${x%y}; b=($U); zzrun $a/$b"],
      ["zzrun $(b/", "a=$\\(b; c=($U); zzrun $a/$c"],
      // A builtin has its own name, and a program run by another is not one.
      ["zzrun c/", "a=c; jobs -x unset a; b=($U); zzrun $a/$b"],
      ["zzrun c/", "a=c; un\u017fet a; b=($U); zzrun $a/$b"],
      // Nor is one behind a word that is no wrapper but on a disk that folds it.
      ["zzrun c/", "a=c; \u017fudo unset a; b=($U); zzrun $a/$b"],
      ["zzrun c/", "a=c; doa\u017f unset a; b=($U); zzrun $a/$b"],
      ["zzrun c/", "a=c; xarg\u017f unset a; b=($U); zzrun $a/$b"],
      ["zzrun c/", "a=c; \u017fudo a=1 read a; b=($U); zzrun $a/$b"],
      // An escape a `$'…'` string has no meaning for: its letter alone, as zsh and ksh read it.
      ["mv **", "$'\\mv' a b"],
      ["cat .env", "cat $'\\.env'"],
      ["git push **", "git $'\\push' a"],
      ["zzrun **", "zsh -c \"$'\\zzrun' a\""],
      ["zzrun **", "ksh -c \"$'\\zzrun' a\""],
      ["zzrun \u00e9", "zzrun $'\\xe9'"],
      ["zz a; b", "a=(sh -c 'zz a; b')"],
    ] as const) {
      expect({ line, fires: decides(rule, line, "restrict") }).toEqual({ line, fires: true });
    }
  });

  test("a shell given a file reads that, and a number names no program", () => {
    for (const line of [
      "a | sh <f",
      "a | bash 0<f",
      "a | sh <<E\nb\nE",
      "if (( $# == 0 )); then a; fi",
      "while (( $# > 0 )); do shift; done",
      "source ./f && a",
      "a=b; unset a; $a c",
      "x=a; sh <<<$x",
      'v=$(b); cat <<<"$v"',
    ]) {
      expect({ line, fires: decides("zz", line, "restrict") }).toEqual({ line, fires: false });
    }
  });

  test("one long text used often is read as often as it fits", () => {
    const text = "a".repeat(9_000);
    for (const [line, why] of [
      [`v=${text}; ${"b $v; ".repeat(7)}`, undefined],
      [`v=${text}; a=(${"$v ".repeat(7)})`, undefined],
      [`v=${text}; a=(${"$v ".repeat(8)})`, "a line whose variables expand past what is read"],
      [`v=${text}; ${"b $v; ".repeat(8)}`, "a line whose variables expand past what is read"],
    ] as const) {
      expect(shellRestrictReading(line).unknownProgram).toBe(why as string);
    }
  });

  test("by name alone, and for an ask", () => {
    const unread = ROWS.filter(({ line }) => !decides("zzrun**", line, "restrict"));
    expect(unread).toEqual([]);
    expect(ROWS.length).toBeGreaterThan(200);
  });
});

// ---------------------------------------------------------------------------
// Against the shells that are installed
// ---------------------------------------------------------------------------

describe("a variable that may hold nothing, for a deny on what is left", () => {
  const fires = (line: string): boolean => decides("zzrun /", line, "restrict");

  test("is read as nothing wherever it may not be set when the command runs", () => {
    for (const line of [
      "true && d=a; zzrun $d/",
      "a || d=b && zzrun $d/",
      "d=a | b; zzrun $d/",
      "d=a & zzrun $d/",
      "a &&\nd=b\nzzrun $d/",
      "(d=a); zzrun $d/",
      "if a; then d=b; fi; zzrun $d/",
      "if a; then d=b; else zzrun $d/; fi",
      "for d in $n; do :; done; zzrun $d/",
      "for d in; { :; }; zzrun $d/",
      "while a; do d=b; done; zzrun $d/",
      "case x in a) d=b;; esac; zzrun $d/",
      "case x in (a) d=b;; (b) zzrun $d/;; esac",
      "f() { d=a; }; zzrun $d/",
      "f() { zzrun $d/; }; d=a; f",
      "d=a; f() { local d; zzrun $d/; }; f",
      "f() { zzrun $2/; }; f a",
      "f() { shift; zzrun $1/; }; f a",
      "d=a; unset d; zzrun $d/",
      "d=a; sh -c 'zzrun $d/'",
      "x=$(zzrun $d/); d=a; b",
      "trap 'zzrun $d/' 0; d=a",
      "f() { trap 'zzrun $1/' 0; }; f a",
      "d=a; sh <<'E'\nzzrun $d/\nE",
      "sh <<E\nd=a; zzrun $d/\nE\nd=a",
      "d=${1-a}; zzrun $d/",
      "[ ] && d=a; zzrun ${n:-$d}/",
      "env d=a b; zzrun $d/; d=a",
      "local d=a; zzrun $d/",
      "sh -c 'local d=a; zzrun $d/'",
      "export -f d=a; zzrun $d/",
      "export -p d=a; zzrun $d/",
      "readonly -f d=a; zzrun $d/",
      "bash -c 'declare -r d\nd=a\nzzrun $d/'",
      "bash -c 'export d=a >/no/f; zzrun $d/'",
      "bash -c 'declare d=a >/no/f; zzrun $d/'",
      "read d </no/f; zzrun $d/",
      "d=a >/no/f; zzrun $d/",
      "bash -c 'declare -f d=a; zzrun $d/'",
      "bash -c 'declare -p d=a; zzrun $d/'",
      "bash -c 'declare -A d=a; zzrun $d/'",
      "bash -c 'd=([1]=a); zzrun $d/'",
      "d=a; unset 'd[0]'; zzrun $d/",
      "d=(a b); zzrun ${d[2]}/",
      "d=(); zzrun ${d[@]}/",
      "d=a; sh <<<'zzrun $d/'",
      "d=a; env -S 'zzrun ${d}/'",
      "d=a; ENV='$(zzrun $d/)' sh -ic :",
      "d=a; env 'BASH_FUNC_q%%=() { zzrun $d/; }' bash -c q",
      "read -p d d </no/f; zzrun $d/",
      // Where `sh` has no `declare` and no `+=`.
      "declare d=a; zzrun $d/",
      "d+=a; zzrun $d/",
    ]) {
      expect({ line, fires: fires(line) }).toEqual({ line, fires: true });
    }
    // Every one of several, however many texts each may hold.
    const many = "abcde".replace(/./g, (c) => `[ ] && ${c}=1; [ ] && ${c}=2; `);
    expect(fires(`${many}zzrun $a$b$c$d$e/`)).toBe(true);
  });

  test("is not where the line surely sets it first", () => {
    for (const line of [
      "d=a; zzrun $d/",
      "true && d=a && zzrun $d/",
      "if a; then d=b; zzrun $d/; fi",
      "if d=a; then zzrun $d/; fi",
      "for d in a b; do zzrun $d/; done",
      "while read -r d; do zzrun $d/; done",
      "case x in a) d=b; zzrun $d/;; esac",
      "d=a; case $x in *) zzrun $d/;; esac",
      "d=a; f() { zzrun $d/; }; f",
      "f() { zzrun $1/; }; f a",
      "function f { zzrun $1/; }; f a",
      "d=a; eval 'zzrun $d/'",
      "d=a; x=$(zzrun $d/)",
      "d=a; trap 'zzrun $d/' 0",
      "d=a; sh <<E\nzzrun $d/\nE",
      "cat <<E\nd=a; zzrun \\$d/\nE",
      "sh -c 'zzrun $1/' s a",
      "d=$(b); zzrun $d/",
      "d=${1:-a}; zzrun $d/",
      "d=a; zzrun ${n:-$d}/",
      "export d=a; zzrun $d/",
      "d=a; { (b) } & zzrun $d/",
      "f() { local d=a; zzrun $d/; }; f",
      "bash -c 'declare d=a; zzrun $d/'",
      "bash -c 'declare -x d=a; zzrun $d/'",
      "d=a; readonly d; zzrun $d/",
      "readonly d=a; zzrun $d/",
      "d=a; readonly d; d=b; zzrun $d/",
      "read -r -p x d; zzrun $d/",
      "read -r d <<<a; zzrun $d/",
      "d=a 2>/dev/null; zzrun $d/",
      "export d=a >&2; zzrun $d/",
      "IFS= read -r d; zzrun $d/",
      "f() { d=a; zzrun $d/; }; export -f f; bash -c f",
      "f() { zzrun $1/; }; export -f f; f a",
      "case x in esac; d=a; zzrun $d/",
      "case x in case) d=a;; esac; d=b; zzrun $d/",
      "bash -c 'd[0]=a; zzrun $d/'",
      "bash -c 'd=(a b); zzrun ${d[1]}/'",
      "bash -c 'd=(a b); i=1; zzrun ${d[$i]}/'",
      "bash -c 'd=(a b); zzrun \"${d[@]}\"/'",
      "f() d=a; d=b; zzrun $d/",
      'dirs=(dist build); zzrun "${dirs[0]}"/',
      'dirs=(dist build); zzrun "${dirs[@]}"/',
      "bash -c 'declare -r d=a; zzrun $d/'",
      "set -- a; zzrun ${1:-b}/",
    ]) {
      expect({ line, fires: fires(line) }).toEqual({ line, fires: false });
    }
  });
});

const SHELLS = ["/bin/sh", "/bin/dash", "/usr/bin/dash", "/bin/bash", "/bin/ash"].filter(
  (shell) => process.platform !== "win32" && existsSync(shell),
);

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "shell-reader-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const many = (k: number, text: (i: number) => string): string =>
  Array.from({ length: k }, (_, i) => text(i)).join("");
const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * Run every line of the table in one process of `shell`, named `sh`: each in
 * a subshell of its own, with nothing on PATH but the stub and what the lines
 * reach it through. Returns each line's runs, by its place in the table.
 */
function runTable(shell: string, name: string): Map<number, string[]> {
  const home = join(dir, name);
  const bin = join(home, "bin");
  const log = join(home, "log");
  Bun.spawnSync(["/bin/mkdir", "-p", bin, join(home, "cwd")]);
  symlinkSync(shell, join(bin, "sh"));
  for (const tool of ["cat", "env", "xargs", "bash"]) {
    const at = ["/bin", "/usr/bin"].map((d) => join(d, tool)).find((path) => existsSync(path));
    if (at !== undefined) symlinkSync(at, join(bin, tool));
  }
  // It writes to a file, so a line that closes or redirects its output hides
  // no run, and stops a line that runs it more than five times.
  const write = `printf '%s' "$N" >>"$LOG"; for w; do printf '|%s' "$w" >>"$LOG"; done; printf '~\\n' >>"$LOG"`;
  writeFileSync(join(bin, "zzrun"), `#!/bin/sh\n${write}\n`);
  chmodSync(join(bin, "zzrun"), 0o755);
  const lines = ROWS.map(
    ({ line }, i) =>
      `N=${i}; C=0; : >f; ( eval ${quoted(line)} ) </dev/null >/dev/null 2>&1 3>&- || :`,
  );
  const stub = `zzrun() { C=$((C+1)); [ "$C" -gt 5 ] && exit; ${write}; }`;
  const script = join(home, "table.sh");
  writeFileSync(script, `export N LOG\n${stub}\n${lines.join("\n")}\nwait\n`);
  writeFileSync(log, "");
  Bun.spawnSync([join(bin, "sh"), script], {
    cwd: join(home, "cwd"),
    // A shell started as at a login, or as at a prompt, reads and writes its own files there.
    env: { PATH: bin, LOG: log, HOME: home },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: 90_000,
  });
  const runs = new Map<number, string[]>();
  for (const entry of readFileSync(log, "utf8").split("~\n").slice(0, -1)) {
    const [row, ...words] = entry.split("|");
    const at = Number(row);
    runs.set(at, [...(runs.get(at) ?? []), ["zzrun", ...words].join(" ")]);
  }
  return runs;
}

describe.skipIf(SHELLS.length === 0)("the shells on this machine", () => {
  for (const [n, shell] of SHELLS.entries()) {
    test(`${shell} runs no line of the table that a deny does not fire on`, () => {
      const runs = runTable(shell, `shell-${n}`);
      for (const [at, ran] of runs) {
        const { rule, line } = ROWS[at] as (typeof ROWS)[number];
        const unread = ran.filter((words) => !denied(words, line));
        expect({ rule, line, unread }).toEqual({ rule, line, unread: [] });
      }
      // Any of the four runs more than a third of it.
      expect(runs.size).toBeGreaterThan(ROWS.length / 3);
    }, 120_000);
  }
});

// ---------------------------------------------------------------------------
// What an allow rests on
// ---------------------------------------------------------------------------

describe("an allow covers a line only as every shell reads it", () => {
  test("none covers text the line does not show as a command", () => {
    const LINES: ReadonlyArray<readonly [string, string]> = [
      ["echo **", 'echo "a $\\\n(rm x)"'],
      ["echo **", 'echo "${E:-\'}"; rm x; echo "${E:-\'}"'],
      ["echo **", "echo a &>f rm x"],
      ["echo **", "echo a <\\\n<echo\necho '\necho\nrm x #'"],
      ["test **", "test -v 'a[$(rm x)]'"],
      ["x=1 **", "x=1 unset 'a[$(rm x)]'"],
      ["{q}>f **", "{q}>f rm x"],
    ];
    for (const [rule, line] of LINES) {
      expect({ line, allowed: decides(rule, line, "allow") }).toEqual({ line, allowed: false });
      expect(readShellChain(line)).toBeUndefined();
      expect(readShellLine(line).opaque).toBeDefined();
    }
  });

  test("none covers a line inside a line whose program its text does not give", () => {
    const LINES: ReadonlyArray<string> = [
      "v=a; \\$v b",
      'IFS=,; $"a" b',
      "$'1a\\x62' c",
      "((x*2)); a",
      "<&- a ${E:-b}",
      "a <<#E | sh",
      "b <<#E; v=a; $v c",
      "v=a; echo $(b <<#E; $v\n)",
      "echo $((2*3))",
      "x=a; echo $(($x))",
      'echo "${x:-$((n+1))}"',
      "env 1*=2 b",
      "env - a?",
      "sudo -u a 1*=$(b) c",
      "sudo -R /a* b",
      "sudo --us a* b",
      "xargs -i a? b",
      "xargs --replace a? b",
      "xargs -J a? b",
      "sh -oc a* b",
      'env -S "a\\_* b"',
      "v='a \\$(b)'; sh <<<\"$v\"",
      'v=(a b); "${v[@]}"',
      "v=(a b); ${v[0]} c",
      "a | bash -login ./b",
      "a | bash -posix b",
    ];
    for (const inner of LINES) {
      const line = `sh -c '${inner.replaceAll("'", "'\\''")}'`;
      expect({ inner, allowed: decides("sh **", line, "allow") }).toEqual({
        inner,
        allowed: false,
      });
    }
  });

  test("none covers a line only one wrapper would run", () => {
    for (const [rule, line] of [
      ["timeout **", "timeout --split-string '$(b)' 2 c"],
      ["a && **", "a && builtin '--split-string=$(b)' c"],
      ["a | **", "a | bash -posix f"],
      ["a | **", "a | bash -norc -oc +O f"],
      ["a | **", "a | sh -norc -xo - -"],
      ["a | **", "a | zsh +O -cs x"],
    ] as const) {
      expect({ line, allowed: decides(rule, line, "allow") }).toEqual({ line, allowed: false });
    }
  });

  test("a line every shell reads alike keeps its allow", () => {
    const LINES: ReadonlyArray<readonly [string, string]> = [
      ["npm test **", "npm test -- --watch &>/dev/null"],
      ["npm test **", "npm test -- a &>out.txt && npm test -- b"],
      ["git log **", "git log --oneline 2>&1 | git log -1"],
      ["awk **", "awk '{n[$(NF-1)]++} END {for (k in n) print k}' access.log"],
      ["grep **", "grep -E '(a|b)\\[' src"],
      ["git commit **", 'git commit -m "it\'s (done) [1]"'],
      ["make **", 'make A="${A}" B=${B:-1}'],
      ["sh **", "sh -c 'for f in a b; do echo \"$f\"; done; n=$((n+1)); ls ${D:-.}'"],
      ["sh **", 'sh -c \'git commit -m "$(cat a)" && [ -n "$B" ] && npm test\''],
    ];
    for (const [rule, line] of LINES) {
      expect({ line, allowed: decides(rule, line, "allow") }).toEqual({ line, allowed: true });
    }
  });

  test("an ordinary line runs no unknown program", () => {
    for (const line of [
      'for f in *.ts; do echo "$f"; done',
      'while read -r l; do echo "$l"; done < list.txt',
      "ls | xargs -I{} sh -c 'echo {}'",
      'sh -c "cd $(git rev-parse --show-toplevel) && make"',
      'sh -c "prettier $(pwd)/*.ts"',
      'read -r d; bash -c "ls $d/*.ts"',
      "cat <<'EOF' > notes.md\n# it's `code` and $(x)\nEOF",
      "python3 - <<'PY'\nprint('hi')\nPY",
      "git commit -m \"$(cat <<'EOF'\nfix: it's done (at last)\nEOF\n)\"",
      "node server.js & pid=$!; sleep 1; kill $pid",
      "trap 'rm -f tmp' EXIT; make",
      'a=1 b=2 c=3 d=4 e=5 f=6 g=7; bash -c "x $a $b $c $d $e $f $g"',
      "a[0]=1; echo ${a[0]}",
      "declare -A m; m[k]=v; echo ${m[k]}",
      'args=(-a "$b"); npm test "${args[@]}"',
      'files=(a.ts b.ts); npm test "${files[@]}"',
      '"${PYTHON}" a.py',
      'a "; e=$(d=($e))',
      '"${JAVA_HOME}/bin/java" -jar x.jar',
      'files="${files:+$files }x"; files="${files:+$files }y"; git add $files',
      'for i in a b; do s="${s:+$s,}$i"; done; echo "$s"',
      'x="a${x:+,}${x}"; git status',
      'x="${x:-a}"; npm test "$x"',
      'make CC="${CC:-gcc}"; $CC -v',
      '[[ "$a" =~ ^(b|c)$ ]] && npm test',
      'echo "a; $(b) c $(d=(1 2); echo "${d[1]}")"; npm test',
      'IFS=,; read -r a b < list; ~/bin/tool "$a"',
      "env -u CI NODE_ENV=test npm test",
      // An `env` line that every version of it reads the same.
      "env A=1 make",
      "env -uSSH_AUTH_SOCK ssh h",
      "env -i sort -S 10M f",
      "env FOO=1 gcc -S x.c",
      "env -S 'gcc -O2' -DSIZE=4 x.c",
      "env -S gcc -c x.c -S",
      "env -S curl -sS http://x",
      "env -S 'curl -S http://x'",
      "env -S 'A=1 curl -S' http://x",
      "env -S 'git log' --stat",
      "env -S 'deno run' -A x.ts",
      "env -S 'npm test' -- -S",
      "env -S b d -iS c",
      "env -S b --split c",
      "env -S 'A=1 node' 'my file.js'",
      "env -S A=1 node 'my file.js'",
      "env -S '-i node' x.js",
      "env -S '-i' node x.js",
      "env -S A=1 -uSSH_AUTH_SOCK ssh h",
      "env -S 'npm test # all'",
      "env -S '-u X' 'A=b c' make",
      "env -S 'node -e' 'let a = 1; f(a)'",
      "env -S '-i PATH=/bin node' 'my file.js'",
      "env -S 'PATH=${HOME}/bin node' x.js",
      "env -S '--unset=${X} make'",
      "env -S 'npm test ${FLAGS}'",
      `env -S "npm test --prefix $(pwd)"`,
      `env -S "docker run -v $(pwd):/w img"`,
      "env -S 'npm run' 'build x' $ARGS",
      "env -S 'npm test' -- \"$(cat f)\"",
      "env -S 'npm test' 'a b' *.ts",
      "env --unset FOO make",
      "env --unset FOO --unset BAR npm test",
      "env --unset=FOO make",
      "env --unset=FOO ./run.sh",
      "env --ignore-environment ls",
      "ls | xargs -n 1 -P 4 npm test --",
      // An IFS splits what a variable holds, and not a line it hands over whole.
      "IFS=$'\\n'; c='ls -l'; eval \"$c\"",
      "IFS=,; c='ls -l'; sh -c \"$c\"",
      // Nor does it change what runs where only arguments are split.
      "IFS=$'\\n'; f=$(ls); sudo rm $f",
      // One a substitution prints splits nothing else when it prints blanks alone.
      'IFS=$(echo -en "\\n\\b"); dir=/opt/app; bash $dir/run.sh',
      "IFS=$(printf '\\n\\t'); f=a.b; python3 $f",
      'IFS=$(echo -ne "\\n\\t"); f=a.b; python3 $f',
      `IFS="$(printf '\\n')"; o=--dry-run; sudo -n $o make`,
      'IFS=`echo -e "\\n"`; dir=/opt/app; bash $dir/run.sh',
      // An alias is not opened inside its own text, behind another alias either.
      "alias sudo='sudo '\nalias apt='sudo apt'\napt install x",
      "alias sudo='sudo '\nalias apt='sudo apt'\nsudo apt install x",
      "alias time='time '\nalias make='time make'\nmake all",
      "cat >> a.rc <<'EOF'\nalias sudo='sudo '\nalias apt='sudo apt'\nEOF\nsudo apt update",
      "IFS=$'\\n'; f=$(ls); bash run.sh -v $f",
      "IFS=$'\\n'; f=$(ls); bash -c 'npm test \"$@\"' _ $f",
      "IFS=$'\\n'; f=$(ls); python3 a.py $f",
      "IFS=,; f='a,b'; python3 a.py $f",
      "IFS=,; f='a,b'; python3 -u a.py $f",
      "IFS=,; f='a,b'; deno run --allow-read a.ts $f",
      "IFS=,; f='a,b'; timeout 5 npm test $f",
      "IFS=,; f='a,b'; python3 -c 'print(1)' $f",
      "IFS=,; f='a,b'; node --eval 'a()' $f",
      "IFS=,; f='a,b'; bash run.sh $f",
      "IFS=,; f='a,b'; bash -c 'npm test' $f",
      "IFS=,; f='a,b'; timeout $t npm test $f",
      "IFS=,; f='a,b'; . ./a.sh $f",
      // Nor where a word is one whatever splits it.
      "IFS=,; n=5; timeout $n npm test",
      "IFS=$'\\n\\t'; u=jenkins; sudo -u $u npm test",
      "IFS=$(a); u=jenkins; sudo -u $u npm test",
      "s=$(IFS=,; echo \"${a[*]}\"); o='-n 5'; nice $o npm test",
      "IFS=$' \\t\\n'; o='-n 5'; nice $o npm test",
      "old=$IFS; IFS=,; IFS=$old; o='-u FS'; sudo $o npm test",
      'old=$IFS; IFS=,; IFS="${old}"; o="-n 5"; nice $o npm test',
      "IFS=$'\\n'; unset IFS; u=a; sudo -u $u npm test",
      "unset IFS; x='npm test'; $x",
      // One in front of a command is that command's own.
      'while IFS= read -r h; do timeout $t curl -s "$h"; done < hosts',
      't="5 "; while IFS= read -r h; do timeout $t curl -s "$h"; done < hosts',
      "while IFS= read -r f; do bash -n $f; done",
      "while IFS=: read -r u _; do sudo -u $u crontab -l; done",
      "x='npm test'; while IFS= read -r a; do $x \"$a\"; done <list",
      // An alias is not opened again inside its own text.
      "alias ls='ls -G'; ls",
      "alias ls='ls -G'\nls | cat; ls $(ls a)",
      "alias grep='grep --color=auto'; ls | grep x",
      "alias sudo='sudo '; sudo apt install x",
      "alias sudo='sudo '\nalias ls='ls -G'\nsudo ls",
      "alias a='b x'\nalias b='a y'\na",
      "alias a='a; a'\na",
      "alias ls='command ls -G' ll='ls -l'\nll",
      'ls() { command ls -G "$@"; }; ls a',
      'ENV=$(git branch --show-current); echo "$ENV" | cat',
      "echo {1..5} {a,b}/{c,d}",
      "cat f | ssh host 'cat > g'",
      "curl -s https://example.test | sh install.sh",
    ]) {
      expect({ line, why: shellRestrictReading(line).unknownProgram }).toEqual({
        line,
        why: undefined,
      });
    }
    // Nor does a deny fire through the line's spelling as a path, with a `..` folded.
    for (const line of [
      'here="$(dirname "${0%/*}")/../.."',
      'enable -f "${D%/*}"/../lib/x realpath',
    ]) {
      expect({ line, fires: decides("zz", line, "restrict") }).toEqual({ line, fires: false });
    }
  });
});

// ---------------------------------------------------------------------------
// Where a redirection writes
// ---------------------------------------------------------------------------

describe("the options a shell is started with", () => {
  const SHELLS_OF_BASH = ["bash", "sh", "/bin/bash"];

  test("a line it is handed is found behind any of them, long ones after one dash too", () => {
    const OPTIONS: ReadonlyArray<ReadonlyArray<string>> = [
      ["-login"],
      ["-posix"],
      ["-noprofile", "-norc"],
      ["-rcfile", "f"],
      ["-init-file", "f", "-e"],
      ["--rcfile", "f", "-verbose"],
      ["-oe", "pipefail"],
      ["-login", "-o", "errexit", "+O", "extglob"],
    ];
    for (const shell of SHELLS_OF_BASH) {
      for (const options of OPTIONS) {
        const argv = [shell, ...options, "-c", "a b"];
        expect({ argv, lines: linesRunBy(argv) }).toEqual({
          argv,
          lines: expect.arrayContaining(["a b"]),
        });
      }
    }
  });

  test("where the program can't be told, the argv is one of the lines it runs", () => {
    for (const [argv, line] of [
      [["env", "-S", "a", "-S", "b c"], "env -S a -S b\\ c"],
      [["env", "-iS", "a;", "", "b"], "env -iS a\\; '' b"],
      [["env", "-u", "-Sa b", "c\nd"], "env -u -Sa\\ b c'\n'd"],
      [["bash", "+c", "a"], "bash +c a"],
      [["xargs", "sh"], "xargs sh"],
    ] as const) {
      expect(linesRunBy(argv)).toContain(line);
      expect(shellRestrictReading(line).unknownProgram).toBeDefined();
    }
    expect(linesRunBy(["env", "-S", "a", "b"])).toEqual(["a b"]);
    expect(linesRunBy(["env", "-u", "A", "a", "-S", "b"])).toEqual([]);
  });

  test("the program behind an `env` option that takes a value, and behind a `-`", () => {
    for (const line of [
      "env -f a zzrun b",
      "env --file a zzrun b",
      "env --env0-from a zzrun b",
      "env -- - zzrun b",
      "env -- - A=1 zzrun b",
      "env -i -- A=1 - zzrun b",
      "env - -x=u zzrun b",
    ]) {
      expect({ line, fires: decides("zzrun b", line, "restrict") }).toEqual({ line, fires: true });
      expect(shellRestrictReading(line).unknownProgram).toBeUndefined();
    }
  });

  test("a plain name behind an `env --unset` is a variable, and a program", () => {
    for (const line of [
      "env --unset A zzrun b",
      // To an `env` with no long options that is a `-u` and its value.
      "env --unset zzrun b",
      "sudo env --un zzrun b",
      "env -S '--unset zzrun b'",
    ]) {
      expect({ line, fires: decides("zzrun b", line, "restrict") }).toEqual({ line, fires: true });
      expect(shellRestrictReading(line).unknownProgram).toBeUndefined();
    }
    // Any other word there, and a program that runs more, can't be told.
    for (const line of [
      "env --unset -u A b",
      "env --unset -i --unset b c",
      "env --unset -i --unset b",
      "env --unset A=1 b",
      "env --unset $(a) b",
      "env --unset $x b",
      "env --unset <(a) b",
      "env --unset nice a",
      "env --unset bash -c 'a b'",
      "env --unset python3 -c a",
      "env --unset eval a",
      "echo b | xargs -I% env --unset % a",
      "echo b | xargs -IX env --unset X a",
      "echo b | xargs env --unset",
    ]) {
      const { unknownProgram } = shellRestrictReading(line);
      expect({ line, isTold: unknownProgram === undefined }).toEqual({ line, isTold: false });
    }
  });

  test("each reading of an option that may take a name is kept", () => {
    expect(linesRunBy(["sh", "-oc", "errexit", "a b"]).sort()).toEqual(["a b", "errexit"]);
  });

  test("the words that name code are told for each reading of the options", () => {
    expect(linesRunBy(["env", "-a", "sh", "-c", "a b"])).toEqual(["a b"]);
    const both = (...words: string[]) => [
      programWords(words),
      programWords(words, undefined, true),
    ];
    expect(both("env", "-a", "k", "./x")).toMatchObject([
      { programs: [0, 3] },
      { programs: [0, 2] },
    ]);
    expect(both("env", "-a", "PATH=d", "x")).toMatchObject([
      { programs: [0, 3], paths: [] },
      { programs: [0, 3], paths: [{ from: 3, path: "d" }] },
    ]);
    for (const option of ["-R", "--chroot"]) {
      expect(both("sudo", option, "k", "./x")).toMatchObject([
        { programs: [0, 3] },
        { programs: [0, 2] },
      ]);
    }
    expect(both("env", "--chd=d", "./x")).toMatchObject([
      { chdirs: [{ from: 2, dir: "d" }] },
      { chdirs: [] },
    ]);
    // Behind a setting `env` takes no more options; `sudo` does.
    expect(both("sudo", "A=1", "--chd=d", "./x")).toMatchObject([
      { chdirs: [{ from: 3, dir: "d" }] },
      { chdirs: [] },
    ]);
    expect(both("env", "A=1", "--chd=d", "./x")).toMatchObject([{ chdirs: [] }, { chdirs: [] }]);
    expect(both("bash", "-init-file", "f", "./x.sh")).toMatchObject([
      { operands: [3], kernelScript: 3 },
      { operands: [2, 3] },
    ]);
    // No reading but a deny's takes one of these for the script the kernel opens.
    for (const option of ["-debug", "-debugger", "-login", "--debug"]) {
      const scripts = both("bash", option, "./x.sh").map((found) => found.kernelScript);
      expect({ option, scripts }).toEqual({ option, scripts: [2, undefined] });
    }
    // A line's command is given in each.
    const programs = shellProgramWords("env -a k ./x").commands.map((c) => c.programs.programs);
    expect(programs).toEqual(
      expect.arrayContaining([
        [0, 2],
        [0, 3],
      ]),
    );
    expect(shellProgramWords("sh - bash -norc -s <f").commands).toContainEqual({
      words: ["sh", "-", "bash", "-norc", "-s"],
      programs: { programs: [0], operands: [2], chdirs: [], paths: [] },
      dirs: [{ logical: "", physical: "" }],
      patterns: [],
    });
    // Where they agree, there is one.
    const [deny, allow] = both("env", "-C", "d", "PATH=e", "bash", "-eo", "pipefail", "./x.sh");
    expect(allow).toEqual(deny as ProgramWords);
  });

  test("a respelled line is read past a program that can't be told, for what a rule may name in it", () => {
    const line = "IFS=/n; u=jenkins; sudo -u $u true; g() { cat $1/c; }; g b";
    const read = (respelled: boolean, text = line) => {
      const { spellings, unknownProgram } = shellRestrictReading(text, undefined, respelled);
      return { named: spellings.includes("cat b/c"), told: unknownProgram === undefined };
    };
    expect(read(false).told).toBe(false);
    expect(read(true)).toEqual({ named: true, told: true });
    // Also in text that is only put together while other text is read.
    const held = `IFS=/n; u=jenkins; sudo -u $u true; p='$(cat b'; x='a[$(y="b[$p/c)]"; let y)]'; let x`;
    expect(read(true, held)).toEqual({ named: true, told: true });
    // Once a limit stops the reading, or the text as written shows no program, it says so.
    const many = Array.from({ length: 70 }, (_, i) => `x=a${i}`).join("; ");
    expect(read(true, `${many}; $x b`).told).toBe(false);
    expect(read(true, "$(a) b").told).toBe(false);
  });

  test("a command of very many words is read to its end", () => {
    const many = ["sh", ...Array.from({ length: 700_000 }, () => "x")];
    expect(programWords(many).operands.length).toBe(700_000);
    // Slow by construction: more words than one call takes as arguments.
  }, 20_000);

  test("and so is a script, or that it reads its input", () => {
    for (const shell of SHELLS_OF_BASH) {
      expect(programWords([shell, "-login", "./x.sh"])).toMatchObject({
        operands: [2],
        kernelScript: 2,
      });
      expect(readsShellOnInput([shell, "-norc"])).toBe(true);
    }
    // In either reading of a wrapper's options.
    expect(readsShellOnInput(["env", "-a", "sh"])).toBe(true);
    expect(readsShellOnInput(["env", "-a", "k", "sh"])).toBe(true);
    // One that has no long options reads letters.
    expect(readsShellOnInput(["sh", "-posix", "errexit"])).toBe(true);
    expect(shellProgramWords("sh -login d <s.sh").commands.map((read) => read.stdinScript)).toEqual(
      ["s.sh", "s.sh"],
    );
    expect(programWords(["dash", "-login", "./x.sh"]).kernelScript).toBeUndefined();
  });
});

describe("a redirection's target, for a deny that names it", () => {
  const FILES = ["/etc/hosts", "'/etc/hosts'", '"/etc/hosts"', "/etc/ho\\sts", "/etc/'hosts'"];

  test("is read in place, quoted or not, with a blank after the operator or none", () => {
    for (const file of FILES) {
      for (const op of [">", "> ", ">>", ">> ", ">|", ">| ", "2>", "2> ", "<", "< ", "<>"]) {
        const bare = op.trim();
        const inner = file.replaceAll('"', "'").replaceAll("\\", "\\\\");
        for (const line of [
          `tee a ${op}${file}`,
          `sudo tee a ${op}${file} b`,
          `sh -c "tee a ${op}${inner}"`,
        ]) {
          for (const rule of [`tee * ${bare} /etc/hosts**`, `tee * ${bare}/etc/hosts**`]) {
            expect({ line, rule, fires: decides(rule, line, "restrict") }).toEqual({
              line,
              rule,
              fires: true,
            });
          }
        }
      }
    }
  });

  test("with the variables the line sets, and with no program at all", () => {
    for (const line of [
      "f=hosts; tee a > /etc/$f",
      'f=/etc; tee a >"$f/hosts"',
      "f=/etc/hosts; tee a >$f",
      "f=(etc hosts); tee a >/${f[0]}/${f[1]}",
    ]) {
      expect(decides("tee * > /etc/hosts", line, "restrict")).toBe(true);
    }
    for (const line of ["> '/etc/hosts'", ">/etc/hosts", 'A=1 >"/etc/hosts"']) {
      expect(decides("**> /etc/hosts", line, "restrict")).toBe(true);
    }
  });

  test("is not a command of its own", () => {
    for (const line of ["echo x > 'rm -rf build'", "echo x >'rm -rf build'"]) {
      expect(decides("rm**", line, "restrict")).toBe(false);
      expect(shellRestrictSpellings(line)).not.toContain("rm -rf build");
    }
  });

  test("changes nothing a command without one is read as, nor the words a gate places", () => {
    const work: ShellWork = { steps: 0 };
    expect(shellRestrictSpellings("f=x; tee a b", work).sort()).toEqual(["f=x", "tee a b"]);
    const target = `f=${"a".repeat(1000)}; ${"tee a > $f; ".repeat(200)}`;
    expect(shellRestrictReading(target).unknownProgram).toBe(
      "a line whose variables expand past what is read",
    );
    expect(shellProgramWords(target).commands.map((c) => c.words)).toEqual([["tee", "a"]]);
  });

  test("a gate's words: a list's elements, and where a line inside another starts", () => {
    const wordsOf = (line: string) =>
      shellProgramWords(line).commands.map(({ words, dirs }) => [words, dirs]);
    // From where the line starts, once a `cd` or when it runs cannot be told.
    for (const [line, inner] of [
      ["cd $d; eval ./x", "./x"],
      ["cd $d; x $(./y)", "./y"],
      ["cd && sh -c ./x", "./x"],
      ["cd a; trap ./x EXIT; cd b", "./x"],
    ] as const) {
      expect({ line, words: wordsOf(line) }).toEqual({
        line,
        words: expect.arrayContaining([[[inner], [{ logical: "", physical: "" }]]]),
      });
    }
    expect(wordsOf("cd a && eval ./x")).toContainEqual([["./x"], [{ logical: "a", physical: "" }]]);
    // Its elements stand in it as they are written, as a command would.
    for (const [words, programs] of [
      [["sh", "-e", "./x.sh"], { operands: [2] }],
      [["-e", "./x.sh"], { programs: [0] }],
    ] as const) {
      expect(shellProgramWords('a=(-e ./x.sh); sh "${a[@]}"').commands).toContainEqual(
        expect.objectContaining({ words, programs: expect.objectContaining(programs) }),
      );
    }
    // A CDPATH the line sets may send a `cd` anywhere.
    expect(wordsOf("cd a; coproc ./x")).toContainEqual([
      ["./x"],
      [
        { logical: "", physical: "" },
        { logical: "a", physical: "" },
      ],
    ]);
    expect(wordsOf("CDPATH=d; cd a; coproc ./x")).toContainEqual([["./x"], undefined]);
    // In each directory the text as written may leave it in.
    for (const [line, logical] of [
      ["a=(cd c && eval ./x)", ""],
      [". /dev/stdin <<E\ncd a && sh -c ./x\ncd b\nE\nsh -c ./x", "b"],
      [". /dev/stdin <<E\ncd b\nE\na $(./x)", "b"],
      ["cd a && sh -c ./x; cd $D; trap ./x EXIT", "a"],
    ] as const) {
      const places = wordsOf(line).flatMap(([words, dirs]) =>
        (words as string[])[0] === "./x" ? ((dirs as { logical: string }[]) ?? []) : [],
      );
      expect({ line, places }).toEqual({
        line,
        places: expect.arrayContaining([{ logical, physical: "" }]),
      });
    }
    // And where a wrapper moves to, with its variables put in, in a list too.
    for (const line of ["a=(env -C b sh -c ./x)", "d=b; a=(env -C $d sh -c ./x)"]) {
      expect(wordsOf(line)).toContainEqual([["./x"], [{ logical: "", physical: "b" }]]);
    }
    expect(wordsOf("a=({sh,-c,./x})").map(([words]) => words)).toContainEqual(["./x"]);
    // With what the line sets put in, at every level.
    expect(wordsOf('v=./x; sh -c "a $v"').map(([words]) => words)).not.toContainEqual(["a", "$v"]);
    expect(wordsOf('a=(); sh "${a[@]}" ./x').map(([words]) => words)).toContainEqual(["sh", "./x"]);
    expect(wordsOf('IFS=,; a=(./x ./y); sh "${a[*]}"').map(([words]) => words)).toContainEqual([
      "sh",
      "${a[*]}",
    ]);
    // One the line may change, or give twice, is left as it is written.
    for (const line of ["[ ] && a=(./x ./y); sh ${a[1]}", "sh ${a[1]}; a=(./x ./y)"]) {
      expect(wordsOf(line).map(([words]) => words)).toContainEqual(["sh", "${a[1]}"]);
    }
    const built = 'ab=(./x ./y); n=b; declare "a$n[0]=./z"; sh ${ab[1]}';
    expect(wordsOf(built).map(([words]) => words)).toContainEqual(["sh", "${ab[1]}"]);
    for (const change of [
      "a=(./x ./z)",
      "a+=(./z)",
      "declare 'a[1]=./x'",
      "read 'a[1]'",
      ": ${a[1]:=./z}",
      "((a[1]=5))",
      'read "$n"',
      "[ ] && a=(./z)",
      "a=([1]=./z)",
      "x ${a[01]}",
      "x=${a[i]}",
    ]) {
      const line = `a=(./x ./y); ${change}; sh \${a[1]}`;
      const run = wordsOf(line).filter(([words]) => (words as string[])[0] === "sh");
      expect(run.length).toBeGreaterThan(0);
      for (const command of run) {
        expect({ line, command }).toEqual({
          line,
          command: [["sh", "${a[1]}"], [{ logical: "", physical: "" }]],
        });
      }
    }
  });
});

// ---------------------------------------------------------------------------
// The parts
// ---------------------------------------------------------------------------

describe("readShell", () => {
  const text = (line: string, shell: string): string => {
    const dialect = ALL_DIALECTS.find((d) => d.name === shell);
    if (dialect === undefined) throw new Error(shell);
    const [command] = readShell(line, dialect, "commands", 1, { steps: 0 }).list.commands;
    const [word] = command?.tokens ?? [];
    return word?.redirect === false ? word.parts.map((p) => p.text).join("") : "";
  };

  test("a `$'…'` string's escapes, as each shell decodes them", () => {
    const ESCAPES: ReadonlyArray<readonly [string, string, string, string]> = [
      // the string, bash 5, bash 3.2, ash
      ["\\x7a", "z", "z", "z"],
      ["\\172", "z", "z", "z"],
      ["\\572", "z", "z", "/"],
      ["\\x{7a}", "z", "z", "\\x{7a}"],
      ["\\u007a", "z", "\\u007a", "\\u007a"],
      ["\\U0000007a", "z", "\\U0000007a", "\\U0000007a"],
      ["\\xc3\\xbc", "ü", "ü", "ü"],
      ["\\e", "\u001b", "\u001b", "\\e"],
      ["\\cA", "\u0001", "\u0001", "\\cA"],
      ["\\'\\\"\\\\\\t", "'\"\\\t", "'\"\\\t", "'\"\\\t"],
      ["\\0x", "", "", "x"],
      ["\\q", "\\q", "\\q", "\\q"],
    ];
    for (const [inner, bash, bash3, ash] of ESCAPES) {
      const line = `$'a${inner}'`;
      expect([line, text(line, "bash"), text(line, "bash 3"), text(line, "ash")]).toEqual([
        line,
        `a${bash}`,
        `a${bash3}`,
        `a${ash}`,
      ]);
    }
    expect(text("$'a\\x7a'", "dash")).toBe("$a\\x7a");
  });

  describe("the work is the length of the line, whatever it repeats", () => {
    const CASES: ReadonlyArray<readonly [string, (k: number) => string]> = [
      ["redirections", (k) => `x ${">f ".repeat(k)}`],
      ["one variable in every target", (k) => `f=${"a".repeat(50)}; x ${">$f ".repeat(k)}`],
      ["descriptors closed", (k) => ">&- ".repeat(k)],
      ["operators over line breaks", (k) => `x ${">\\\n>\\\n f ".repeat(k)}`],
      ["line breaks", (k) => `x${"\\\n".repeat(k)}`],
      ["here-documents on one line", (k) => `x ${"<<E ".repeat(k)}\n${"a\nE\n".repeat(k)}`],
      ["here-documents never ended", (k) => "x <<E\na\n".repeat(k)],
      ["here-documents in substitutions", (k) => "$(x <<E\na\nE\n) ".repeat(k)],
      ["backslashes before a line break", (k) => `x <<E\n${"\\".repeat(k)}\nE`],
      ["case statements", (k) => "case x in x) y;; esac; ".repeat(k)],
      ["case statements never ended", (k) => "case x in x) ".repeat(k)],
      ["`((` that never close", (k) => "((".repeat(k)],
      ["arithmetic", (k) => "((1)) && ".repeat(k)],
      ["parameter expansions in one another", (k) => `${"${x:-".repeat(k)}${"}".repeat(k)}`],
      ["subscripts", (k) => `a${"[".repeat(k)}`],
      ["arrays", (k) => "a=(".repeat(k)],
      ["many assignments", (k) => `${"a=1 ".repeat(k)}zz`],
      ["assignments and nothing else", (k) => "a=1 ".repeat(k)],
      ["assignments and files", (k) => `${"a=1 ".repeat(k)}${">/dev/null ".repeat(k)}`],
      ["`time`", (k) => "time ".repeat(k)],
      [
        "a wrapper in a variable, for one command",
        (k) => `a='env ${"-i ".repeat(k)}'; ${"$a ".repeat(k)}`,
      ],
      [
        "a wrapper in a variable, for many commands",
        (k) => `a='sudo ${"{b,c} ".repeat(k)}'; ${"$a; ".repeat(k)}`,
      ],
      [
        "a wrapper in a variable that is used before it is set",
        (k) => `${"$a ".repeat(k)}; a='env ${"-i ".repeat(k)}'`,
      ],
      [
        "a wrapper in a variable that many commands use before it is set",
        (k) => `${"$a; ".repeat(k)}a='env ${"-i ".repeat(k)}'`,
      ],
      ["a list joined often", (k) => `a=(${"x ".repeat(k)}); y ${"${a[*]} ${a[@]} ".repeat(k)}`],
      [
        "many lines in one long folder",
        (k) => `cd ${"a".repeat(k)}; ${many(k, (i) => `eval x${i}; `)}`,
      ],
      ["functions called", (k) => `f() { $1 a; }; ${"f b; ".repeat(k)}`],
      [
        "variables with many texts",
        (k) => `${Array.from({ length: k }, (_, i) => `x=${10_000 + i}; `).join("")}$x`,
      ],
      [
        "many variables in one command",
        (k) =>
          `${Array.from({ length: k }, (_, i) => `x${10_000 + i}=1; `).join("")}y ${Array.from({ length: k }, (_, i) => `$x${10_000 + i} `).join("")}`,
      ],
      ["a value that grows", (k) => "x=$x:a; ".repeat(k)],
      ["aliases", (k) => `alias a=b\n${"a;".repeat(k)}`],
      ["brace lists in one another", (k) => `${"{a,".repeat(k)}${"}".repeat(k)}`],
      ["brace lists in a row", (k) => "{a,b}".repeat(k)],
      ["here-strings", (k) => `sh; ${"x <<<a; ".repeat(k)}`],
      ["quoted subscripts", (k) => `x '${"a[$(b)]".repeat(k)}'`],
      ["elements of a list", (k) => many(k, (i) => `a[${i}]=x; `)],
      ["elements used", (k) => `a=(b c); ${"y ${a[1]} ${a[$i]}; ".repeat(k)}`],
      ["a list added to", (k) => "a+=(x); ".repeat(k)],
      ["a long list", (k) => `a=(${"x ".repeat(k)}); y "\${a[@]}"`],
      ["elements in one another", (k) => `y ${"${a[".repeat(k)}${"]}".repeat(k)}`],
      ["trims in one another", (k) => `y ${"${a%".repeat(k)}${"}".repeat(k)}`],
      ["lengths in one another", (k) => `y ${"${#a".repeat(k)}${"}".repeat(k)}`],
      ["a value split on an IFS", (k) => `IFS=,; x=${"a,".repeat(k)}; y $x`],
      ["calls that differ", (k) => `f() { g $1 $2; }; ${many(k, (i) => `f ${i} b; `)}`],
      ["shifts", (k) => `f() { ${"shift; ".repeat(k)} g $1; }; f a b c d`],
      ["many words and many shifts", (k) => `set -- ${"a ".repeat(k)}; ${"shift; ".repeat(k)}g $1`],
      [
        "long words and many shifts",
        (k) => `set -- ${`${"a".repeat(k / 10)} `.repeat(64)}; ${"shift; ".repeat(k)}g $1`,
      ],
      ["lists written out", (k) => many(k, (i) => `a${i}=(b c); y \${a${i}[1]}; `)],
      ["lines parsed again", (k) => `x=$(a); ${'eval "b $x c"; '.repeat(k)}`],
      ["here-documents for a shell", (k) => `x='a;b'; ${"sh <<E\n$x $(c) d\nE\n".repeat(k)}`],
      ["words in patterns", (k) => "case case in case|esac) y;; esac; ".repeat(k)],
      ["`time` with options", (k) => "time -p a; ".repeat(k)],
      ["functions with no braces", (k) => "f() d=x; ".repeat(k)],
      ["names made readonly", (k) => many(k, (i) => `readonly d${i}; d${i}=x; `)],
      ["a shell's options", (k) => `bash ${"-login ".repeat(k)}-c 'a b'`],
      ["lines in a line", (k) => `sh -c '${'eval "x $a"; a=(b); '.repeat(k)}'`],
      ["strings of two readings", (k) => `x ${"$'a\\'b' ".repeat(k)}`],
      ["directories", (k) => "cd a || x; ".repeat(k)],
      ["sequences with a zero in front", (k) => "y {01..12}; ".repeat(k)],
      ["an alias with two texts", (k) => `alias a='b '; alias a='c '; ${"a ".repeat(k)}`],
      [
        "an alias with 64 texts",
        (k) => `${many(64, (i) => `alias a='b${i} '; `)}${"a ".repeat(k)}`,
      ],
    ];
    for (const [name, make] of CASES) {
      // Slow by construction: each shape is read at two lengths, three ways.
      test(name, () => {
        const [small, large] = [100, 800].map((k) => {
          const work: ShellWork = { steps: 0 };
          readShellLine(make(k), work);
          shellRestrictSpellings(make(k), work);
          shellProgramWords(make(k), work);
          return work.steps;
        }) as [number, number];
        expect(small).toBeGreaterThan(0);
        // Eight times the length: a square of it would be 64.
        expect(large / small).toBeLessThan(10);
      }, 20_000);
    }
  });

  test("texts in one another are placed as often as they fit, and past that it is said", () => {
    // Each shell reads the words in front of a here-document in its own way.
    const words = "a &>f $'\\572' $'\\u007a' >&- b";
    const nest = (deep: number, body: string): string =>
      deep === 0 ? body : `${words}\nsh <<E${deep}\n${nest(deep - 1, body)}\nE${deep}\n`;
    const two = nest(2, `./x; ${"y; ".repeat(400)}`);
    expect(shellRestrictReading(two).unknownProgram).toBeUndefined();
    expect(shellProgramWords(two).commands.map((read) => read.words.join(" "))).toContain("./x");
    expect(shellProgramWords(two).stopped).toBeUndefined();
    const four = nest(4, "y; ".repeat(600));
    const work: ShellWork = { steps: 0 };
    expect(shellProgramWords(four, work).stopped).toBe(
      "a line whose variables expand past what is read",
    );
    expect(work.steps).toBeLessThan(200 * four.length);
    // Slow by construction: a text is read some two hundred times over.
  }, 120_000);

  test("a gate is told when a limit keeps words from it, and not when a program is unknown", () => {
    const deep = "a line nested deeper than is read";
    const long = "a line whose variables expand past what is read";
    const big = "b".repeat(3000);
    for (const [line, stopped] of [
      // One that holds itself has no end.
      [`x='eval "$x"'; eval "$x"`, deep],
      // The same text, once more and deeper.
      [`alias q='eval "./x"'\nq; eval "eval 'cd a && q'"`, deep],
      ["a $(b $(c $(d $(./x))))", deep],
      [`v=${big}\nalias q='a $v; b $v'\n${many(60, (i) => `eval 'c${i}; q'; `)}./x`, long],
      [`v=${big}\nalias q='a <(b $v)'\n${many(80, (i) => `eval 'c${i}; q'; `)}./x`, long],
      [`v=${"a".repeat(30_000)}; ${many(8, (i) => `a${i} $v; `)}./x $v`, long],
      // More texts than are kept for one alias, more than are read for aliases that combine,
      // and a list that spreads into more than is read.
      [`${many(70, (i) => `alias a=x${i}\n`)}a`, long],
      [`${many(9, (i) => `alias a='x${i} '\nalias b='y${i} '\n`)}a b c`, long],
      ["y {1..200}{1..200}{1..200}", long],
      [`${"nice ".repeat(17)}./x`, "a program behind more wrappers than are read"],
      [`${"time ".repeat(17)}./x`, "a program behind more reserved words than are read"],
    ] as const) {
      const told = shellProgramWords(line).stopped;
      expect({ line: line.slice(0, 80), told }).toEqual({ line: line.slice(0, 80), told: stopped });
    }
    for (const line of [
      "$(a) b",
      "a | sh",
      "*x a",
      "IFS=,; $x a",
      ": ${!a:=b}; c",
      "source <(a)",
      "alias ls='ls -G'; ls",
      many(200, (i) => `eval 'a${i}'; `),
    ]) {
      expect({ line, stopped: shellProgramWords(line).stopped }).toEqual({
        line,
        stopped: undefined,
      });
    }
  });

  test("a text is placed for each folder it starts in and each value it is handed", () => {
    const placed = (line: string) =>
      shellProgramWords(line).commands.map(({ words, dirs, programs }) => ({
        words: words.join(" "),
        dirs: dirs?.map((d) => d.logical),
        paths: programs.paths.map((p) => p.path),
      }));
    // The same text read from two places in the line, by way of an alias or a shell of its own.
    for (const [line, both] of [
      [
        "sh <<A\ncd a; sh <<E\n./x\nE\nA\nsh <<B\ncd b; sh <<E\n./x\nE\nB",
        [
          { words: "./x", dirs: ["", "a"], paths: [] },
          { words: "./x", dirs: ["", "b"], paths: [] },
        ],
      ],
      [
        "alias q='x $v'\nv=1; v=2; eval 'v=1; q'; eval 'v=2; q'",
        [
          { words: "x 1", dirs: [""], paths: [] },
          { words: "x 2", dirs: [""], paths: [] },
        ],
      ],
      [
        "alias q='cd a; ./x'\neval 'CDPATH=b; q'; eval 'q'",
        [
          { words: "./x", dirs: undefined, paths: [] },
          { words: "./x", dirs: ["", "a"], paths: [] },
        ],
      ],
      [
        "alias q='x y'\neval 'PATH=d; q'; eval 'q'",
        [
          { words: "x y", dirs: [""], paths: ["d"] },
          { words: "x y", dirs: [""], paths: [] },
        ],
      ],
      // And once more after what the line sets has given it other words.
      ["eval 'a; eval q'; eval 'alias q=./x; eval q'", [{ words: "./x", dirs: [""], paths: [] }]],
      [
        "alias r='$v'\nalias q='r'\nv=./a; v=./b; eval 'v=./a; q'; eval 'v=./b; q'",
        [
          { words: "./a", dirs: [""], paths: [] },
          { words: "./b", dirs: [""], paths: [] },
        ],
      ],
      ["eval 'a; eval q'; eval 'hash -p ./x q; eval q'", [{ words: "./x", dirs: [""], paths: [] }]],
      // Also behind a program that is unknown.
      ["$(a) b; alias q=./x\nq", [{ words: "./x", dirs: [""], paths: [] }]],
    ] as const) {
      expect({ line, placed: placed(line) }).toEqual({
        line,
        placed: expect.arrayContaining(both.map((one) => ({ ...one }))),
      });
    }
  });

  test("a long line of short `eval`s and `sh -c`s is read to its end", () => {
    const line = `${many(2000, (i) => `eval x${i};`)}sh -c 'zzrun a'`;
    expect(shellRestrictReading(line).unknownProgram).toBeUndefined();
    expect(decides("zzrun **", line, "restrict")).toBe(true);
    expect(shellProgramWords(line).commands.map(({ words }) => words)).toContainEqual([
      "zzrun",
      "a",
    ]);
    // Slow by construction: two thousand lines are read, three times over.
  }, 60_000);

  test("what the texts of one command combine to is bounded, for a rule and for a gate's words", () => {
    const evals = `${many(16, (i) => `x=${i};`)}eval "eval \\"eval \\\\\\"a \\$x \\\\\\$x $x\\\\\\"\\""`;
    const LINES = [
      ...[8, 13, 18, 40].map((k) => `alias a='b '; alias a='c '; ${"a ".repeat(k)}`),
      `${many(64, (i) => `alias a='b${i} '; `)}a a a a`,
      evals,
    ];
    for (const line of LINES) {
      const work: ShellWork = { steps: 0 };
      expect(shellRestrictReading(line, work).unknownProgram).toBe(
        "a line whose variables expand past what is read",
      );
      shellProgramWords(line, work);
      expect({ line, bounded: work.steps < 100_000 }).toEqual({ line, bounded: true });
    }
  });
});
