import { rootNodeFromAnchor } from "@codama/nodes-from-anchor";
import { createFromRoot } from "codama";
import { renderVisitor } from "@codama/renderers-js";
import * as fs from "fs";
import * as path from "path";

async function main() {
  console.log("Generating typed TypeScript client targeting @solana/kit via Codama...");

  // Prefer the committed IDL; fall back to a fresh `anchor build` output.
  const candidates = [
    path.resolve(process.cwd(), "lib/solana/idl/blind_vault.json"),
    path.resolve(process.cwd(), "target/idl/blind_vault.json"),
  ];
  const idlPath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!idlPath) {
    throw new Error(`IDL file not found (looked in ${candidates.join(", ")}). Run 'anchor build' first.`);
  }

  const outputDir = path.resolve(process.cwd(), "lib/solana/generated");

  // Read Anchor IDL
  const idl = JSON.parse(fs.readFileSync(idlPath, "utf8"));

  // Convert Anchor IDL to Codama AST
  const root = rootNodeFromAnchor(idl);
  const codama = createFromRoot(root);

  // Render TypeScript client using @solana/kit bindings
  codama.accept(
    renderVisitor(outputDir, {
      generatedFolder: "",
      deleteFolderBeforeRendering: true,
    })
  );

  // Remove generated package.json so the monorepo root package.json governs
  const nestedPkgJson = path.join(outputDir, "package.json");
  if (fs.existsSync(nestedPkgJson)) {
    fs.unlinkSync(nestedPkgJson);
  }

  console.log(`✓ Codama TypeScript client successfully generated in ${outputDir}/index.ts`);
}

main().catch((err) => {
  console.error("FATAL ERROR in generate-client:", err);
  process.exit(1);
});
