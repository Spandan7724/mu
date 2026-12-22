import { lstat, mkdir, realpath, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock, writeFileAtomic } from "@mu-agent/agent/internal";
import { z } from "zod";
import { parseRole } from "./custom-roles.ts";
import { CustomState } from "./custom-state.ts";
import { type Customizations, digest, readBounded } from "./customizations.ts";
import { muHome } from "./identity.ts";

const meter = `export default {
  name: 'meter',
  activate(api) {
    api.ui?.registerWidget({
      id: 'usage', slot: 'editor.above',
      create: () => ({
        render: s => ({type:'meter', label:s.collapsed?'ctx':'Context', value:s.tokens, limit:s.tokens?s.limit:0})
      })
    });
  }
};\n`;
const panel = `export default {
  name:'findings',
  activate(api) {
    api.ui?.registerWidget({
      id:'review', slot:'sidebar.right',
      create() {
        let index=0;
        return {
          input(key,row) {
            if(key==='up') index--;
            if(key==='down') index++;
            if(key==='click' && row>0) index+=row-1;
            api.ui.invalidate();
          },
          render(s) {
            index=Math.max(0,Math.min(index,s.findings.length-1));
            return {type:'column',children:[
              'Reviewer · '+s.findings.length+' findings',
              ...s.findings.slice(index,index+s.rows-1).map((line,i)=>(!i&&s.focused?'> ':'  ')+line)
            ]};
          }
        };
      }
    });
  }
};\n`;
const template = z.enum(["meter", "findings", "reviewer"]);
const scope = z.enum(["home", "project"]);
const change = z
  .object({ version: z.literal(1), kind: template, scope, hash: z.string(), input: z.string() })
  .strict();
type Change = z.infer<typeof change>;
const help =
  "Customization API 1 · use /layout first for existing widgets. Preview: /customize meter home · /customize reviewer project parser.ts · /customize findings home · /customize undo";
function source(kind: Change["kind"], input: string) {
  if (kind === "reviewer") {
    const text = `---\nid: team.reviewer\ndescription: Review approved files for correctness.\ncontext: isolated\ntools: [read]\nfiles: [${input}]\nmaxTurns: 8\n---\nRead only the approved files. Return one finding per line with file and line number.\n`;
    parseRole(text);
    return text;
  }
  const text = kind === "meter" ? meter : panel;
  new Bun.Transpiler({ loader: "ts" }).transformSync(text);
  return text;
}
async function target(catalog: Customizations, item: Change, create: boolean) {
  const root = await realpath(item.scope === "home" ? catalog.home : catalog.cwd);
  const role = item.kind === "reviewer";
  const folder = join(muHome(root), role ? "agents" : "extensions");
  for (const dir of [muHome(root), folder]) {
    const info = await lstat(dir).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info && !info.isDirectory()) throw Error("Expected a regular directory");
    if (!info && create) await mkdir(dir, { mode: 0o700 });
  }
  return join(folder, role ? "reviewer.md" : `${item.kind}.ts`);
}
export class Author {
  private pending: Change | undefined;
  constructor(private catalog: Customizations) {}
  async run(args: string) {
    const [action, where, ...rest] = args.trim().split(/\s+/);
    if (!action || action === "help") return help;
    const c = this.catalog;
    const history = join(new CustomState(c.home, c.cwd, c.profile).project, "last-edit.json");
    if (action === "apply" || action === "undo")
      return withFileLock(history, async () => {
        if (action === "undo") {
          const last = change.parse(JSON.parse((await readBounded(history)) ?? "null"));
          const path = await target(c, last, false);
          const actual = await readBounded(path);
          if (!actual || digest(actual) !== last.hash || actual !== source(last.kind, last.input))
            throw Error("File changed; refusing to delete it");
          await unlink(path);
          await unlink(history);
          return `Removed ${last.kind}. Run /reload-extensions.`;
        }
        const item = this.pending;
        if (!item || where !== item.hash.slice(0, 12)) throw Error("Preview this change first");
        const path = await target(c, item, true);
        const text = source(item.kind, item.input);
        await writeFile(path, text, { flag: "wx", mode: 0o600 });
        await writeFileAtomic(history, JSON.stringify(item), { mode: 0o600 });
        this.pending = undefined;
        return `Created ${path}. Not enabled. Run /extensions review ${item.kind === "reviewer" ? "team.reviewer" : item.kind}.`;
      });
    this.pending = undefined;
    const kind = template.parse(action);
    const input = rest.join(" ");
    const text = source(kind, input);
    const item: Change = { version: 1, kind, scope: scope.parse(where), input, hash: digest(text) };
    const path = await target(c, item, false);
    if ((await readBounded(path)) !== undefined)
      throw Error("File already exists; refusing to overwrite it");
    this.pending = item;
    return [
      `New ${item.scope} file: ${path}`,
      kind === "reviewer"
        ? "Isolated read-only role"
        : "Trusted code with OS access after separate approval",
      ...text.split("\n").map((line) => `+ ${line}`),
      `/customize apply ${item.hash.slice(0, 12)}`,
    ].join("\n");
  }
}
