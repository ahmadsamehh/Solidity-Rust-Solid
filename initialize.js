import "dotenv/config";
import { mkdirSync, writeFileSync, rmSync } from "fs";
import { execSync, exec } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
import { sync as glob } from "glob";
import { promisify } from "util";

const __filename = fileURLToPath(import.meta.url);
const dirname = path.dirname(__filename);

const contractRoot = path.resolve(
  dirname,
  process.env.PUBLIC_STELLAR_CONTRACT_PATH
);

let smartContracts = [];

const execAsync = promisify(exec);

// ###################### Create User ########################

function createUser() {
  try {
    execSync(
      `stellar keys generate --fund ${process.env.PUBLIC_STELLAR_ACCOUNT} --network ${process.env.PUBLIC_STELLAR_NETWORK}`,
      { encoding: "utf8" }
    );

    console.log(
      `Created and funded Stellar identity "${process.env.PUBLIC_STELLAR_ACCOUNT}".`
    );
  } catch (err) {
    const msg = [
      err?.message,
      err?.stdout,
      err?.stderr,
    ]
      .filter(Boolean)
      .join("\n");

    if (msg.includes("already exists")) {
      console.log(
        `Stellar identity "${process.env.PUBLIC_STELLAR_ACCOUNT}" already exists. Using it directly.`
      );
      return;
    }

    console.error("Failed to create Stellar identity:");
    console.error(msg);
    throw err;
  }
}

// ###################### Build Contracts ########################

function removeFiles(pattern) {
  glob(pattern).forEach((entry) => rmSync(entry, { force: true }));
}

function buildAll() {
  removeFiles(`${contractRoot}/target/wasm32v1-none/release/*.wasm`);
  removeFiles(`${contractRoot}/target/wasm32v1-none/release/*.d`);

  execSync("stellar contract build", {
    stdio: "inherit",
    cwd: contractRoot,
  });

  console.log("Build complete");
}

// ###################### Deploy Contracts ########################

function filenameNoExtension(filename) {
  return path.basename(filename, path.extname(filename));
}

async function deploy(wasm) {
  const alias = filenameNoExtension(wasm);

  const { stdout } = await execAsync(
    `stellar contract deploy --wasm "${wasm}" --ignore-checks --alias ${alias} --source ${process.env.PUBLIC_STELLAR_ACCOUNT} --network ${process.env.PUBLIC_STELLAR_NETWORK} --rpc-url ${process.env.PUBLIC_STELLAR_RPC_URL} --network-passphrase "${process.env.PUBLIC_STELLAR_NETWORK_PASSPHRASE}"`
  );

  smartContracts.push({
    alias,
    wasm,
    contractid: stdout.trim(),
  });

  console.log(`Deployed ${alias}`);
}

async function deployAll() {
  console.log("Deploying all contracts");

  const wasmFiles = glob(
    `${contractRoot}/target/wasm32v1-none/release/*.wasm`
  );

  if (wasmFiles.length === 0) {
    throw new Error("No wasm files found to deploy.");
  }

  for (const wasm of wasmFiles) {
    await deploy(wasm);
  }
}

// ###################### Create Bindings ########################

function bind({ alias, contractid }) {
  execSync(
    `stellar contract bindings typescript --contract-id ${contractid} --output-dir ${dirname}/packages/${alias} --overwrite`,
    { stdio: "inherit" }
  );

  execSync(`npm i`, {
    cwd: `${dirname}/packages/${alias}`,
    stdio: "inherit",
  });

  execSync(`npm run build`, {
    cwd: `${dirname}/packages/${alias}`,
    stdio: "inherit",
  });

  execSync(`pnpm add file:./packages/${alias}`, {
    cwd: dirname,
    stdio: "inherit",
  });
}

async function bindAll() {
  for (const contract of smartContracts) {
    bind(contract);
  }
}

// ###################### Import Bindings ########################

function importContract({ alias, contractid }) {
  const outputDir = `${dirname}/src/contracts`;
  mkdirSync(outputDir, { recursive: true });

  const allowHttp =
    process.env.PUBLIC_STELLAR_NETWORK === "local" ||
    process.env.PUBLIC_STELLAR_NETWORK === "standalone";

  const importContent =
    `import * as Client from "${alias}";\n` +
    `export default new Client.Client({\n` +
    `  contractId: "${contractid}",\n` +
    `  networkPassphrase: "${process.env.PUBLIC_STELLAR_NETWORK_PASSPHRASE}",\n` +
    `  rpcUrl: "${process.env.PUBLIC_STELLAR_RPC_URL}",\n` +
    (allowHttp ? `  allowHttp: true,\n` : "") +
    `});\n`;

  const outputPath = `${outputDir}/${alias}.ts`;
  writeFileSync(outputPath, importContent);

  const currentContractPath = `${outputDir}/current.ts`;
  const currentContractContent =
    `export { default } from "./${alias}";\n`;

  writeFileSync(currentContractPath, currentContractContent);

  console.log(`Created import for ${alias}`);
  console.log(`Updated current contract alias -> ${alias}`);
}

function importAll() {
  smartContracts.forEach(importContract);
}

// ###################### Generate Dynamic Schema ########################

function detectSimpleType(typeText) {
  const lower = String(typeText).toLowerCase();

  if (lower.includes("u64")) return "u64";
  if (lower.includes("i64")) return "i64";
  if (lower.includes("bool")) return "bool";
  if (lower.includes("string") || lower.includes("str")) return "string";
  if (lower.includes("address")) return "address";

  return "unknown";
}

function cleanType(typeText) {
  return String(typeText).trim().replace(/\s+/g, " ");
}

function parseContractInterfaceText(interfaceText, alias) {
  const lines = interfaceText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const methods = [];

  for (const rawLine of lines) {
    const line = rawLine.replace(/;$/, "");

    if (!line.includes("(") || !line.includes(")")) continue;

    const match = line.match(
      /^(?:pub\s+)?(?:fn\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\((.*)\)(?:\s*->\s*(.*))?$/
    );

    if (!match) continue;

    const methodName = match[1];
    const rawParams = match[2]?.trim() || "";
    const rawOutput = match[3]?.trim() || "void";

    const inputs = [];

    if (rawParams.length > 0) {
      const parts = rawParams
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);

      for (const part of parts) {
        const paramMatch = part.match(
          /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/
        );

        if (!paramMatch) {
          inputs.push({
            name: `arg${inputs.length + 1}`,
            type: "unknown",
            rawType: cleanType(part),
            label: `Argument ${inputs.length + 1}`,
            placeholder: `Enter argument ${inputs.length + 1}`,
          });
          continue;
        }

        const inputName = paramMatch[1];
        const rawType = cleanType(paramMatch[2]);

        // Ignore Soroban runtime env parameter
        if (
          inputName === "env" ||
          rawType === "Env" ||
          rawType.endsWith("::Env")
        ) {
          continue;
        }

        inputs.push({
          name: inputName,
          type: detectSimpleType(rawType),
          rawType,
          label: inputName,
          placeholder: `Enter ${inputName}`,
        });
      }
    }

    methods.push({
      name: methodName,
      label: methodName,
      description: `Auto-generated form for ${methodName}`,
      inputs,
      output: {
        type: detectSimpleType(rawOutput),
        rawType: cleanType(rawOutput),
      },
    });
  }

  return {
    contract: alias,
    generatedAt: new Date().toISOString(),
    methods,
  };
}

async function generateSchema(contract) {
  const outputDir = path.join(dirname, "src/generated");
  mkdirSync(outputDir, { recursive: true });

  const command = `stellar contract info interface --wasm "${contract.wasm}"`;

  const { stdout, stderr } = await execAsync(command, {
    cwd: contractRoot,
  });

  const interfaceText = `${stdout || ""}\n${stderr || ""}`.trim();

  console.log("RAW INTERFACE OUTPUT:\n", interfaceText);

  if (!interfaceText) {
    throw new Error("No interface output was returned from stellar CLI.");
  }

  const parsedSchema = parseContractInterfaceText(interfaceText, contract.alias);

  if (!parsedSchema.methods.length) {
    throw new Error(
      `Schema generation parsed 0 methods. Raw interface output was:\n${interfaceText}`
    );
  }

  const outputPath = path.join(outputDir, "contract-schema.json");
  writeFileSync(outputPath, JSON.stringify(parsedSchema, null, 2));

  console.log(`Generated schema for ${contract.alias}`);
}

async function generateSchemaAll() {
  if (smartContracts.length === 0) {
    throw new Error("No deployed contracts available for schema generation.");
  }

  await generateSchema(smartContracts[0]);
}

// ###################### Main ########################

async function main() {
  createUser();
  buildAll();
  await deployAll();
  await bindAll();
  importAll();
  await generateSchemaAll();
}

main().catch((e) => {
  console.error("Initialization failed", e);
  process.exit(1);
});