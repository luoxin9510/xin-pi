// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are shell text with ${VAR}
// Parser tests of the protect extension's bash command reader. The parser only reads text: no test runs a command it
// parses. The glob tests use a temp directory that is removed after. No timing assertions: the tokenizer counts its steps.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_COMBINATIONS, MAX_DEPTH, parseShellAccess, parseShellDetailed } from "../src/extensions/protect/shell.ts";

let root: string;
const HOME = "/home/u";

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "protect-shell-"));
	mkdirSync(join(root, "node_modules"));
	mkdirSync(join(root, ".git"));
	mkdirSync(join(root, "src"));
	mkdirSync(join(root, "out"));
	writeFileSync(join(root, ".env"), "x");
	writeFileSync(join(root, "a.txt"), "x");
	writeFileSync(join(root, "b.txt"), "x");
	writeFileSync(join(root, "src", "x.ts"), "x");
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

/** `access:path` for each access, paths relative to the temp root (absolute ones kept). */
function hits(command: string, extra: { globEntryCap?: number } = {}): string[] {
	return parseShellAccess(command, { cwd: root, home: HOME, ...extra }).map((a) => {
		const path = a.path.startsWith(`${root}/`) ? a.path.slice(root.length + 1) : a.path === root ? "." : a.path;
		return `${a.access}:${path}`;
	});
}
const writes = (command: string) =>
	hits(command)
		.filter((h) => h.startsWith("write:"))
		.map((h) => h.slice(6));
const reads = (command: string) =>
	hits(command)
		.filter((h) => h.startsWith("read:"))
		.map((h) => h.slice(5));

describe("redirections", () => {
	it.each([
		["echo x > f", ["f"]],
		["echo x >f", ["f"]],
		["echo x >> f", ["f"]],
		["echo x >| f", ["f"]],
		["echo x &> f", ["f"]],
		["echo x &>> f", ["f"]],
		["echo x 2> f", ["f"]],
		["echo x 2>> f", ["f"]],
		["echo x 2>f", ["f"]],
		["echo x >&f", ["f"]],
		["echo x >& f", ["f"]],
		["> f echo x", ["f"]],
		["echo x > a > b", ["a", "b"]],
		["done > out.txt", ["out.txt"]],
		["{ echo a; } > out.txt", ["out.txt"]],
		["(echo a) > out.txt", ["out.txt"]],
		["echo x <> f", ["f"]],
	])("%s", (command, expected) => {
		expect(writes(command)).toEqual(expected);
	});

	it.each([
		"echo x > /dev/null",
		"echo x 2>&1",
		"echo x >&2",
		"echo x 2>&-",
		"echo x > /dev/stderr",
		"echo x > /dev/fd/3",
		"echo x <<< hi",
		"echo '> f'",
		'echo "a > b"',
		"grep -n '>' f",
		"echo a\\>b",
	])("is not a write: %s", (command) => {
		expect(writes(command)).toEqual([]);
	});

	it("reads a git commit as a write to the working directory only, not to the words of its message", () => {
		expect(writes("git commit -m 'rm -rf .git'")).toEqual(["."]);
	});

	it("reads an input redirection", () => {
		expect(reads("cat < .env")).toContain(".env");
		expect(reads("wc -l < .env")).toEqual([".env"]);
		expect(reads("x=$( < .env)")).toEqual([".env"]);
	});

	it("skips a here-document body but checks the redirection of its command", () => {
		const command = "cat > f <<EOF\nrm -rf .git\necho x > g\nEOF\necho y > h";
		expect(writes(command)).toEqual(["f", "h"]);
		expect(writes("cat <<-EOF > f\n\trm x\n\tEOF\necho > h")).toEqual(["f", "h"]);
		expect(writes("cat <<'EOF' > f\n$(rm -rf .git)\nEOF")).toEqual(["f"]);
	});

	it("runs command substitutions inside an unquoted here-document", () => {
		expect(writes("cat <<EOF\n$(rm .git/x)\nEOF")).toEqual([".git/x"]);
		expect(writes("cat <<EOF\n`rm .git/x`\nEOF")).toEqual([".git/x"]);
	});

	it("treats an unclosed here-document body as running to the end, and still checks the commands before it", () => {
		expect(writes("echo a > f && cat <<EOF\nrm .git/x\nno delimiter")).toEqual(["f"]);
		expect(writes("cat <<EOF > .git/config\nbody")).toEqual([".git/config"]);
	});
});

describe("quoting", () => {
	it("handles quotes, escapes and comments", () => {
		expect(writes('echo x > "a b"')).toEqual(["a b"]);
		expect(writes("echo x > 'a b'")).toEqual(["a b"]);
		expect(writes("echo x > a\\ b")).toEqual(["a b"]);
		expect(writes("echo x > $'a\\tb'")).toEqual(["a\tb"]);
		expect(writes("echo x # > f")).toEqual([]);
		expect(writes("echo a\\\n> f")).toEqual(["f"]);
		expect(writes('rm -rf ".git"')).toEqual([".git"]);
		expect(writes("rm -rf '.g'it")).toEqual([".git"]);
	});

	it("allows a command with an unterminated quote", () => {
		expect(hits("echo x > f && echo 'oops")).toEqual([]);
		expect(hits('rm -rf .git "')).toEqual([]);
		expect(hits("echo $(rm .git/x")).toEqual(["write:.git/x"]);
	});
});

describe("chains and structure", () => {
	it("reads every member of a list and every stage of a pipeline", () => {
		expect(writes("a && rm x || rm y; rm z & rm w")).toEqual(["x", "y", "z", "w"]);
		expect(writes("cat a | tee f | tee -a g")).toEqual(["f", "g"]);
		expect(writes("a |& tee f")).toEqual(["f"]);
		expect(writes("rm a\nrm b")).toEqual(["a", "b"]);
	});

	it("reads subshells, groups, substitutions and backticks", () => {
		expect(writes("(rm a; rm b)")).toEqual(["a", "b"]);
		expect(writes("{ rm a; rm b; }")).toEqual(["a", "b"]);
		expect(writes("echo $(rm a)")).toEqual(["a"]);
		expect(writes('echo "$(rm a)"')).toEqual(["a"]);
		expect(writes("echo `rm a`")).toEqual(["a"]);
		expect(writes("echo $(echo $(rm a))")).toEqual(["a"]);
		expect(writes("diff <(rm a) >(tee b)")).toEqual(["a", "b"]);
		expect(writes("echo $((1+2)) > f")).toEqual(["f"]);
		expect(writes("f() { rm a; }; f")).toEqual(["a"]);
	});

	it("reads control structures", () => {
		expect(writes("if true; then rm a; else rm b; fi")).toEqual(["a", "b"]);
		expect(writes("while read l; do rm $l.x; done < list > out")).toEqual(["out"]);
		expect(writes("for f in a b; do rm $f; done")).toEqual(["a", "b"]);
		expect(writes("for f in a .env; do cp x $f; done")).toEqual(["a", ".env"]);
		expect(writes("for f in $(ls); do rm $f; done")).toEqual([]);
		expect(writes("case $x in a) rm a ;; esac")).toEqual(["a"]);
		expect(writes("[[ a > b ]] && rm c")).toEqual(["c"]);
		expect(writes("! rm a")).toEqual(["a"]);
		expect(writes("time rm a")).toEqual(["a"]);
	});

	it("skips wrappers", () => {
		expect(writes("sudo rm a")).toEqual(["a"]);
		expect(writes("sudo -u root rm a")).toEqual(["a"]);
		expect(writes("env X=1 rm a")).toEqual(["a"]);
		expect(writes("env -u X FOO=1 rm a")).toEqual(["a"]);
		expect(writes("/bin/rm a")).toEqual(["a"]);
		expect(writes("command rm a")).toEqual(["a"]);
		expect(writes("nice -n 5 rm a")).toEqual(["a"]);
		expect(writes("timeout 10 rm a")).toEqual(["a"]);
		expect(writes("timeout -s KILL 10 rm a")).toEqual(["a"]);
		expect(writes("nohup rm a &")).toEqual(["a"]);
		expect(writes("X=1 Y=2 rm a")).toEqual(["a"]);
	});

	it("reads bash -c, eval and nested text, with a depth limit", () => {
		expect(writes("bash -c 'rm a'")).toEqual(["a"]);
		expect(writes('sh -lc "rm a; rm b"')).toEqual(["a", "b"]);
		expect(writes("bash -c 'bash -c \"rm a\"'")).toEqual(["a"]);
		expect(writes("eval 'rm a'")).toEqual(["a"]);
		expect(writes("eval rm a")).toEqual(["a"]);
		expect(writes("bash script.sh")).toEqual([]);
		expect(writes('bash -c "$X"')).toEqual([]);
		let deep = "rm a";
		for (let i = 0; i < 12; i++) deep = `bash -c '${deep.replaceAll("'", "'\\''")}'`;
		expect(writes(deep)).toEqual([]);
		let shallow = "rm a";
		for (let i = 0; i < 3; i++) shallow = `bash -c '${shallow.replaceAll("'", "'\\''")}'`;
		expect(writes(shallow)).toEqual(["a"]);
	});

	it("reads xargs and find", () => {
		expect(writes("xargs rm -rf .git")).toEqual([".git"]);
		expect(writes("ls | xargs -n 1 rm")).toEqual([]);
		expect(writes("ls | xargs -I {} cp {} .git/x")[0]).toEqual(".git/x");
		expect(writes("find .git -delete")).toEqual([".git"]);
		expect(writes("find . src -name x -delete")).toEqual([".", "src"]);
		expect(writes("find -L node_modules -type f -exec rm {} +")).toEqual(["node_modules"]);
		expect(writes("find node_modules -exec rm -f {} \\;")).toEqual(["node_modules"]);
		expect(writes("find . -name x -fprint .git/list")).toEqual([".git/list"]);
		expect(writes("find . -name x")).toEqual([]);
	});
});

describe("write commands", () => {
	it.each([
		["tee f g", ["f", "g"]],
		["tee -a f", ["f"]],
		["rm -rf a b", ["a", "b"]],
		["rm -- -rf", ["-rf"]],
		["rm -f -- a", ["a"]],
		["rmdir a", ["a"]],
		["unlink a", ["a"]],
		["shred -n 3 a", ["a"]],
		["touch -d yesterday a", ["a"]],
		["touch a b", ["a", "b"]],
		["mkdir -p -m 755 a/b", ["a/b"]],
		["truncate -s 0 a", ["a"]],
		["chmod 644 a b", ["a", "b"]],
		["chmod -R u+w a", ["a"]],
		["chmod -w a", ["a"]],
		["chmod --reference=x a", ["a"]],
		["chown me:me a", ["a"]],
		["chgrp staff a", ["a"]],
		["sponge a", ["a"]],
		["dd if=a of=b", ["b"]],
		["dd of=/dev/null", []],
		["curl -o f http://x", ["f"]],
		["curl -ofile http://x", ["file"]],
		["curl --output f http://x", ["f"]],
		["curl -c jar http://x", ["jar"]],
		["curl -sS -X POST -H 'a: b' http://x", []],
		["wget -O f http://x", ["f"]],
		["wget --output-document=f http://x", ["f"]],
		["wget -q http://x", []],
		["sort -o f g", ["f"]],
		["uniq in out", ["out"]],
		["base64 -o f -i g", ["f"]],
	])("%s", (command, expected) => {
		expect(writes(command)).toEqual(expected);
	});

	it("handles cp, mv, install, ln and rsync destinations", () => {
		expect(writes("cp a b")).toEqual(["b"]);
		expect(writes("cp -r a b c d")).toEqual(["d", "d/a", "d/b", "d/c"]);
		expect(writes("cp a out/")).toEqual(["out", "out/a"]);
		expect(writes("cp a out")).toEqual(["out", "out/a"]); // `out` exists as a directory
		expect(writes("cp a src")).toEqual(["src", "src/a"]);
		expect(writes("cp a b2")).toEqual(["b2"]);
		expect(writes("cp -t out a b")).toEqual(["out", "out/a", "out/b"]);
		expect(writes("cp --target-directory=out a")).toEqual(["out", "out/a"]);
		expect(writes("cp -f a b")).toEqual(["b"]);
		expect(writes("cp -- a b")).toEqual(["b"]);
		expect(writes("mv a b")).toEqual(["a", "b"]);
		expect(writes("mv a out/")).toEqual(["a", "out", "out/a"]);
		expect(writes("ln -s target link")).toEqual(["link"]);
		expect(writes("ln -sf target out")).toEqual(["out", "out/target"]);
		expect(writes("install -m 644 a b")).toEqual(["b"]);
		expect(writes("install -d a b")).toEqual(["a", "b"]);
		expect(writes("rsync -a --exclude x a/ b/")).toEqual(["b", "b/a"]);
		expect(writes("rsync -a a host:dir")).toEqual([]);
		expect(writes("cp a")).toEqual([]);
	});

	it("handles sed -i in GNU and macOS forms", () => {
		expect(writes("sed -i s/a/b/ f")).toEqual(["f"]);
		expect(writes("sed -i.bak s/a/b/ f g")).toEqual(["f", "g"]);
		expect(writes("sed --in-place s/a/b/ f")).toEqual(["f"]);
		expect(writes("sed --in-place=.bak s/a/b/ f")).toEqual(["f"]);
		expect(writes("sed -n -i -e 's/a/b/' -e 's/c/d/' f")).toEqual(["f"]);
		expect(writes("sed -ni p f")).toEqual(["f"]);
		expect(writes("sed -E -i s/a/b/ f")).toEqual(["f"]);
		// macOS: the suffix is a separate, here empty, word.
		expect(writes("sed -i '' s/a/b/ f")).toEqual(["f"]);
		expect(writes("sed -i '' -e 's/a/b/' f")).toEqual(["f"]);
		expect(writes("sed -i \"\" 's/a/b/' .env")).toEqual([".env"]);
		expect(writes("sed -i -f script.sed f")).toEqual(["f"]);
		expect(writes("sed s/a/b/ f")).toEqual([]);
		expect(writes("sed -e 's/-i//' f")).toEqual([]);
		expect(writes("sed -ei s/a/b/ f")).toEqual([]);
		expect(reads("sed s/a/b/ .env")).toEqual([".env"]);
		expect(reads("sed -n -e p .env")).toEqual([".env"]);
	});

	it("handles perl, ruby and awk in-place edits", () => {
		expect(writes("perl -pi -e 's/a/b/' f")).toEqual(["f"]);
		expect(writes("perl -pi.bak -e 's/a/b/' f g")).toEqual(["f", "g"]);
		expect(writes("perl -i -pe 's/a/b/' f")).toEqual(["f"]);
		expect(writes("perl -e 'print 1' f")).toEqual([]);
		expect(writes("ruby -i -pe 'x' f")).toEqual(["f"]);
		expect(writes("gawk -i inplace '{print}' f")).toEqual(["f"]);
		expect(writes("awk '{print}' f")).toEqual([]);
		expect(reads("awk '{print}' .env")).toEqual([".env"]);
		expect(reads("awk -F: -f prog.awk .env")).toEqual(["prog.awk", ".env"]);
	});

	it("reads git as a write to its directory (not to the pathspecs) and does not track unknown programs", () => {
		expect(hits("git checkout -- .env")).toEqual(["write:."]);
		expect(hits("git status")).toEqual([]);
		expect(hits("python -c \"open('.env','w')\"")).toEqual([]);
		expect(hits("npm run build")).toEqual([]);
		expect(hits("make clean")).toEqual([]);
	});
});

describe("reads", () => {
	it.each([
		["cat .env", [".env"]],
		["cat -n a .env", ["a", ".env"]],
		["tac .env", [".env"]],
		["head -n 5 .env", [".env"]],
		["head -n5 .env", [".env"]],
		["tail -f .env", [".env"]],
		["tail -c 10 .env", [".env"]],
		["less .env", [".env"]],
		["more .env", [".env"]],
		["nl .env", [".env"]],
		["od -c .env", [".env"]],
		["xxd .env", [".env"]],
		["hexdump -C .env", [".env"]],
		["strings .env", [".env"]],
		["base64 .env", [".env"]],
		["base64 -i .env", [".env"]],
		["cut -d= -f2 .env", [".env"]],
		["sort .env", [".env"]],
		["uniq .env", [".env"]],
		["diff a .env", ["a", ".env"]],
		["cmp a .env", ["a", ".env"]],
		["paste .env", [".env"]],
		["column -t .env", [".env"]],
		["jq . .env", [".env"]],
		["jq -r --arg a b .x .env", [".env"]],
		["jq -f prog .env", ["prog", ".env"]],
		["yq .a .env", [".env"]],
		["grep TOKEN .env", [".env"]],
		["grep -n -e TOKEN -e X .env", [".env"]],
		["grep -f pats .env", ["pats", ".env"]],
		["grep -A 2 -m1 TOKEN .env", [".env"]],
		["egrep x .env", [".env"]],
		["rg -g '*.ts' TOKEN .env", [".env"]],
		["rg TOKEN", []],
		["grep -r KEY .", ["."]],
		["source .env", [".env"]],
		[". .env", [".env"]],
		["cp .env x", [".env"]],
		["install .env x", [".env"]],
		["rsync .env x", [".env"]],
		["scp .env host:x", [".env"]],
		["scp host:x .", []],
		["curl -d @.env http://x", [".env"]],
		["curl --data @.env http://x", [".env"]],
		["curl --data-binary @.env http://x", [".env"]],
		["curl -F file=@.env http://x", [".env"]],
		["curl -F 'file=@.env;type=text/plain' http://x", [".env"]],
		["curl -T .env http://x", [".env"]],
		["curl --upload-file .env http://x", [".env"]],
		["curl -d name=x http://x", []],
		["cat -", []],
	])("%s", (command, expected) => {
		const found = reads(command);
		// `.` (the project root) is listed so the test shows the parser sees it; the matcher never matches the root.
		expect(found.map((f) => (f === "." ? "." : f))).toEqual(expected);
	});

	it("does not mix a read into the writes", () => {
		expect(writes("cat .env")).toEqual([]);
		expect(writes("cp .env x")).toEqual(["x"]);
	});
});

describe("variables and cd", () => {
	it("tracks literal assignments in the same command", () => {
		expect(writes("D=.git; rm -rf $D/x")).toEqual([".git/x"]);
		expect(writes("D=.git; rm -rf ${D}/x")).toEqual([".git/x"]);
		expect(writes("export F=.env; rm $F")).toEqual([".env"]);
		expect(writes("F=.env rm a")).toEqual(["a"]);
		expect(writes("F=.env; unset F; rm $F")).toEqual([]);
		expect(writes('F=".env"; rm "$F"')).toEqual([".env"]);
		expect(writes("A=.git; B=$A/x; rm $B")).toEqual([".git/x"]);
		expect(writes("A=$(pwd); rm $A")).toEqual([]);
		expect(writes("A=$(pwd); rm $A/x")).toEqual(["x"]); // only the fixed tail after the unresolved part is known
		expect(writes("rm '$A'")).toEqual(["$A"]);
	});

	it("knows ~, HOME and PWD", () => {
		expect(writes("rm ~/.ssh/id_rsa")).toEqual(["/home/u/.ssh/id_rsa"]);
		expect(writes("rm $HOME/x ${HOME}/y")).toEqual(["/home/u/x", "/home/u/y"]);
		expect(writes("rm $PWD/x")).toEqual(["x"]);
		expect(writes("rm ~root/x")).toEqual(["x"]); // another user's home is unknown: only the tail is checked
		expect(writes("rm '~/x'")).toEqual(["~/x"]);
	});

	it("reads (( )) as arithmetic after reserved words, and a subshell elsewhere", () => {
		for (const c of [
			"if (( x > 2 )); then echo; fi",
			"while (( i < 3 )); do i=1; done",
			"until (( i >= n )); do :; done",
			"! (( x > 2 ))",
			"if :; then :; elif (( x > 2 )); then :; fi",
			"if :; then (( x > 2 )); fi",
			"while :; do (( i < 3 )); done",
			"if :; then :; else (( x > 2 )); fi",
		])
			expect(hits(c), c).toEqual([]);
		expect(writes("if (( $(rm .git/x) )); then :; fi")).toEqual([".git/x"]);
		expect(writes("((echo a); rm .git/x)")).toEqual([".git/x"]);
		expect(writes("((echo a) ) > .git/x")).toEqual([".git/x"]);
	});

	it("leaves an unresolved target alone, and checks the literal tail of a partial one", () => {
		expect(writes("rm $UNKNOWN")).toEqual([]);
		expect(writes("rm $(echo a)")).toEqual([]);
		expect(writes("rm `echo a`")).toEqual([]);
		expect(writes("rm ${#x} $((1+1)) $1 $?")).toEqual([]);
		expect(writes("rm ${X:-a}")).toEqual([]);
		expect(writes("rm $OUT/.git/config")).toEqual([".git/config"]);
		expect(writes("rm $OUT/file")).toEqual(["file"]);
		expect(writes("rm $OUT.git")).toEqual([]);
		const partial = parseShellAccess("rm $OUT/.git/config", { cwd: root, home: HOME })[0];
		expect(partial?.partial).toBe(true);
	});

	it("follows cd and pushd", () => {
		expect(writes("cd .git && echo x > config")).toEqual([".git/config"]);
		expect(writes("cd src; cd ..; rm a")).toEqual(["a"]);
		expect(writes("cd /tmp && rm a")).toEqual(["/tmp/a"]);
		expect(writes("cd ~ && rm a")).toEqual(["/home/u/a"]);
		expect(writes("cd && rm a")).toEqual(["/home/u/a"]);
		expect(writes("pushd .git >/dev/null && sed -i s/a/b/ config")).toEqual([".git/config"]);
		expect(writes("cd -P .git && rm config")).toEqual([".git/config"]);
		expect(writes("D=.git; cd $D && rm config")).toEqual([".git/config"]);
	});

	it("does not leak cd out of a subshell, a pipeline stage or a substitution", () => {
		expect(writes("(cd .git; rm a); rm b")).toEqual([".git/a", "b"]);
		expect(writes("cd .git | cat; rm b")).toEqual(["b"]);
		expect(writes("echo $(cd .git; rm a); rm b")).toEqual([".git/a", "b"]);
		expect(writes("cat | cd .git; rm b")).toEqual(["b"]);
	});

	it("makes the directory unknown after cd -, popd or an unresolved cd, and still checks absolute targets", () => {
		expect(writes("cd -; rm a /abs/b")).toEqual(["/abs/b"]);
		expect(writes("cd .git; popd; rm a /abs/b")).toEqual(["/abs/b"]);
		expect(writes("cd $UNKNOWN; rm a /abs/b")).toEqual(["/abs/b"]);
		expect(writes("cd src; cd -; rm $PWD")).toEqual([]);
		expect(writes("cd src; cd -; rm $OLDPWD/x")).toEqual(["src/x"]);
		expect(writes("cd src; cd ..; rm $OLDPWD/x")).toEqual(["src/x"]);
	});
});

describe("globs and braces", () => {
	it("expands against the file system", () => {
		expect(writes("rm -rf ./*").sort()).toEqual(["a.txt", "b.txt", "node_modules", "out", "src"]);
		expect(writes("rm .[a-z]*").sort()).toEqual([".env", ".git"]);
		expect(writes("rm *.txt")).toEqual(["a.txt", "b.txt"]);
		expect(writes("rm src/*.ts")).toEqual(["src/x.ts"]);
		expect(writes("rm */x.ts")).toEqual(["src/x.ts"]);
		expect(writes("rm nomatch*")).toEqual([]);
		expect(writes("rm 'a*'")).toEqual(["a*"]);
		expect(writes("rm a\\*")).toEqual(["a*"]);
		expect(writes("rm [ab].txt")).toEqual(["a.txt", "b.txt"]);
		expect(writes("rm ?.txt")).toEqual(["a.txt", "b.txt"]);
	});

	it("does not match a leading dot with *, and treats ** as *", () => {
		expect(writes("rm *")).not.toContain(".env");
		expect(writes("rm **")).toEqual(writes("rm *"));
		expect(writes("rm **/x.ts")).toEqual(["src/x.ts"]);
		expect(writes("rm src/**")).toEqual(["src/x.ts"]);
	});

	it("stops at the entry cap in the middle of a directory", () => {
		const big = mkdtempSync(join(tmpdir(), "protect-shell-big-"));
		try {
			for (let i = 0; i < 40; i++) writeFileSync(join(big, `f${String(i).padStart(2, "0")}`), "x");
			const all = parseShellAccess("rm f*", { cwd: big, home: HOME });
			expect(all).toHaveLength(40);
			const capped = parseShellAccess("rm f*", { cwd: big, home: HOME, globEntryCap: 10 });
			expect(capped.length).toBeGreaterThan(0);
			expect(capped.length).toBeLessThanOrEqual(10);
		} finally {
			rmSync(big, { recursive: true, force: true });
		}
	});

	it("expands braces", () => {
		expect(writes("rm {a,b}.txt")).toEqual(["a.txt", "b.txt"]);
		expect(writes("rm file{1..3}")).toEqual(["file1", "file2", "file3"]);
		expect(writes("rm .{git,env}")).toEqual([".git", ".env"]);
		expect(writes("rm '{a,b}'")).toEqual(["{a,b}"]);
		expect(writes("touch x{1..1000}")).toHaveLength(100);
	});
});

describe("loop variables in redirections", () => {
	it("reads a redirection target once for each value of the loop variable", () => {
		expect(writes("for f in a .env; do echo x > $f; done")).toEqual(["a", ".env"]);
		expect(writes('for f in .git/config; do echo x >> "$f"; done')).toEqual([".git/config"]);
		expect(reads("for f in .env; do cat < $f; done")).toEqual([".env"]);
		expect(writes("for f in a b; do echo x > ${f}.log; done")).toEqual(["a.log", "b.log"]);
	});
});

describe("nesting and combination limits", () => {
	it("reads at most MAX_COMBINATIONS values of nested loop variables for one command", () => {
		const values = Array.from({ length: 20 }, (_, i) => `v${i}`).join(" ");
		const loops = "abcde".split("").map((v) => `for ${v} in ${values}; do `);
		const command = `${loops.join("")}echo x > $a$b$c$d$e; ${"done; ".repeat(5)}`;
		const out = parseShellDetailed(command, { cwd: root, home: HOME });
		expect(out.accesses.length).toBeLessThanOrEqual(MAX_COMBINATIONS);
		expect(out.accesses.length).toBeGreaterThan(0);
		expect(out.steps).toBeLessThan(command.length * 200);
	});

	it("keeps what it found when it stops expanding", () => {
		const values = `${Array.from({ length: 19 }, (_, i) => `v${i}`).join(" ")} .env`;
		const out = hits(`for a in ${values}; do for b in ${values}; do echo x > $a/$b; done; done`);
		expect(out).toHaveLength(MAX_COMBINATIONS);
		expect(out[0]).toBe("write:v0/v0");
	});
});

describe("depth limit", () => {
	const nest = (levels: number, inner: string) => `${"echo $(".repeat(levels)}${inner}${")".repeat(levels)}`;

	it("skips only the too-deep part and reads the rest of the line", () => {
		expect(writes(`${nest(MAX_DEPTH + 2, "echo hi")}; rm a`)).toEqual(["a"]);
		expect(writes(`${nest(MAX_DEPTH + 2, "rm deep")}; rm a`)).toEqual(["a"]);
		expect(writes(`${nest(MAX_DEPTH - 2, "rm near")}; rm a`)).toEqual(["near", "a"]);
		expect(writes(`${"(".repeat(MAX_DEPTH + 3)}echo hi${")".repeat(MAX_DEPTH + 3)}; rm a`)).toEqual(["a"]);
		expect(writes(`echo <(${nest(MAX_DEPTH + 2, "echo hi")}) > .git/x`)).toEqual([".git/x"]);
	});

	it("reads text after a too-deep bash -c or heredoc substitution", () => {
		let deep = "rm x";
		for (let i = 0; i < MAX_DEPTH + 3; i++) deep = `bash -c '${deep.replaceAll("'", "'\\''")}'`;
		expect(writes(`${deep}; rm a`)).toEqual(["a"]);
		const heredoc = `cat <<EOF\n${nest(MAX_DEPTH + 2, "echo hi")}\nEOF\nrm a`;
		expect(writes(heredoc)).toEqual(["a"]);
	});
});

describe("function, arithmetic and array forms", () => {
	it("reads the body of `function NAME { ... }`", () => {
		expect(writes("function f { rm a; }")).toEqual(["a"]);
		expect(writes("function f { rm a; }; f")).toEqual(["a"]);
		expect(writes("function f() { rm a; }")).toEqual(["a"]);
		expect(writes("function f { echo x; } > out")).toEqual(["out"]);
	});

	it("reads a command substitution inside an arithmetic expansion", () => {
		expect(writes("echo $(( $(rm a) + 1 ))")).toEqual(["a"]);
		expect(writes("echo $(( 1 + $((2 + $(rm a))) ))")).toEqual(["a"]);
		expect(writes("(( $(rm a) > 1 ))")).toEqual(["a"]);
		expect(writes("echo $((1+2)) > f")).toEqual(["f"]);
	});

	it("does not take an arithmetic command or an array assignment for a redirection or a command", () => {
		expect(hits("(( x > 2 ))")).toEqual([]);
		expect(hits("(( x > 2 )) && rm a")).toEqual(["write:a"]);
		expect(hits("arr=(cat .env)")).toEqual([]);
		expect(hits("arr+=(cat .env); rm a")).toEqual(["write:a"]);
		expect(hits("arr=(a $(rm b) c)")).toEqual(["write:b"]);
		expect(hits("arr=(\n a\n b\n)\nrm c")).toEqual(["write:c"]);
		expect(hits("(cat .env)")).toEqual(["read:.env"]);
	});
});

describe("limits", () => {
	it("counts tokenizer steps in proportion to the length of a large command", () => {
		const line = "echo hello world > out.txt && cat a | grep 'x y' || rm -f \"b c\" # note\n";
		const small = parseShellDetailed(line.repeat(100), { cwd: root, home: HOME });
		const large = parseShellDetailed(line.repeat(1500), { cwd: root, home: HOME });
		const text = line.repeat(1500);
		expect(text.length).toBeGreaterThan(100_000);
		expect(large.steps).toBeLessThanOrEqual(20 * text.length);
		expect(large.steps / text.length).toBeLessThan((small.steps / (line.length * 100)) * 1.5);
		expect(large.accesses.length).toBeGreaterThan(1000);
	});

	it("parses a long single quoted word and a long heredoc linearly", () => {
		const body = "x".repeat(150_000);
		const a = parseShellDetailed(`echo '${body}' > f`, { cwd: root, home: HOME });
		expect(a.accesses).toHaveLength(1);
		expect(a.steps).toBeLessThanOrEqual(20 * body.length);
		const b = parseShellDetailed(`cat <<EOF > f\n${`${body}\n`.repeat(3)}EOF\n`, { cwd: root, home: HOME });
		expect(b.accesses).toHaveLength(1);
		expect(b.steps).toBeLessThanOrEqual(20 * body.length * 3);
	});
});

describe("conformance table", () => {
	// command, expected accesses. The rows were checked by hand against what bash does with the same text.
	const table: [string, string[]][] = [
		["echo hi > a.txt", ["write:a.txt"]],
		["echo hi >> a.txt 2>&1", ["write:a.txt"]],
		["ls 2> /dev/null", []],
		["cmd > out 2> err", ["write:out", "write:err"]],
		["cmd &> out", ["write:out"]],
		["cmd < in > out", ["read:in", "write:out"]],
		["cat a b > c", ["read:a", "read:b", "write:c"]],
		["cat file | tee out", ["read:file", "write:out"]],
		["rm -rf build && mkdir build", ["write:build", "write:build"]],
		["rm -rf .git", ["write:.git"]],
		["rm -rf node_modules", ["write:node_modules"]],
		["rm node_modules/x/y.js", ["write:node_modules/x/y.js"]],
		["cp .env.example .env", ["read:.env.example", "write:.env"]],
		["cp -r src out", ["read:src", "write:out", "write:out/src"]],
		["mv a.txt b.txt", ["write:a.txt", "write:b.txt"]],
		["echo x > .git/config", ["write:.git/config"]],
		["sed -i 's/a/b/' src/x.ts", ["write:src/x.ts"]],
		["sed -i '' 's/a/b/' src/x.ts", ["write:src/x.ts"]],
		["sed 's/a/b/' src/x.ts > out/y.ts", ["read:src/x.ts", "write:out/y.ts"]],
		["tee .env < a", ["write:.env", "read:a"]],
		["git status && git diff > /dev/null", []],
		["git commit -m 'update .env handling'", ["write:."]],
		["echo 'cat .env'", []],
		['echo "rm -rf .git"', []],
		["# rm -rf .git", []],
		["true # echo > .git/x", []],
		["grep -rn TODO src | head -20", ["read:src"]],
		["grep -n pattern .env.example", ["read:.env.example"]],
		["head -c 100 ~/.ssh/id_rsa", ["read:/home/u/.ssh/id_rsa"]],
		["cat ~/.ssh/id_rsa.pub", ["read:/home/u/.ssh/id_rsa.pub"]],
		["curl -s http://x | jq .a", []],
		["npm install && npm test", []],
		["cd src && cat x.ts", ["read:src/x.ts"]],
		["cd src && cd .. && rm a", ["write:a"]],
		["(cd out && touch z)", ["write:out/z"]],
		["export A=.env && cat $A", ["read:.env"]],
		["A=.env cat $A", []],
		["for f in a.txt .env; do echo $f; done", []],
		["xargs rm -rf .git", ["write:.git"]],
		["find . -name '*.log' -delete", ["write:."]],
		["find node_modules -name x -exec rm {} \\;", ["write:node_modules"]],
		["echo a | sudo tee /etc/hosts", ["write:/etc/hosts"]],
		["bash -c 'echo x > .git/config'", ["write:.git/config"]],
		['sh -c "cat .env"', ["read:.env"]],
		["eval 'rm -rf .git'", ["write:.git"]],
		["echo $(cat .env)", ["read:.env"]],
		["echo `cat .env`", ["read:.env"]],
		["VAR=$(cat .env)", ["read:.env"]],
		["cat <<EOF > a\nhello\nEOF", ["write:a"]],
		["cat <<'EOF' | tee a\n> not a redirect\nEOF", ["write:a"]],
		["echo a >a; echo b >b", ["write:a", "write:b"]],
		["echo a>a", ["write:a"]],
		["ls>a", ["write:a"]],
		["ls 1>a", ["write:a"]],
		["ls >&a", ["write:a"]],
		["ls 2>&1 | grep x .env", ["read:.env"]],
		["ls &", []],
		["ls && ls", []],
		["rm ''", []],
		["rm", []],
		["tee", []],
		[">", []],
		["ln -s a b", ["write:b"]],
		["touch a{1,2}", ["write:a1", "write:a2"]],
		["chmod +x script.sh", ["write:script.sh"]],
		["chmod 600 .env", ["write:.env"]],
		["dd if=.env of=copy", ["read:.env", "write:copy"]],
		["wget -O .env http://x", ["write:.env"]],
		["curl -o ~/.bashrc http://x", ["write:/home/u/.bashrc"]],
		["source ./.env", ["read:.env"]],
		["set -a; . .env; set +a", ["read:.env"]],
		["diff .env .env.example", ["read:.env", "read:.env.example"]],
	];
	it.each(table)("%s", (command, expected) => {
		expect(hits(command).sort()).toEqual([...expected].sort());
	});
	it("has about sixty rows", () => {
		expect(table.length).toBeGreaterThanOrEqual(60);
	});
});
