import { Secp256k1Keypair } from "@atproto/crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Array as Arr } from "effect";
import { randomBytesUnsafe } from "effect/crypto/SecureRandom";

const config = ".alchemy/local.env";

await mkdir(".alchemy", { recursive: true, mode: 0o700 });

if (!(await Bun.file(config).exists())) {
  const lines = await Promise.all(
    Arr.map(["A", "B"], async (name) => {
      const signer = await Secp256k1Keypair.create({ exportable: true });
      const key = Buffer.from(await signer.export()).toString("hex");
      const password = Buffer.from(randomBytesUnsafe(16)).toString("hex");

      return `PDS_${name}_SIGNING_KEY=${key}\nPDS_${name}_PASSWORD=${password}\n`;
    }),
  );

  try {
    await writeFile(config, Arr.join(lines, ""), { mode: 0o600, flag: "wx" });
  } catch (cause) {
    if (!(await Bun.file(config).exists())) throw cause;
  }
}

const child = Bun.spawn(
  [
    "bun",
    `--env-file=${config}`,
    "node_modules/alchemy/bin/cli.js",
    "dev",
    ...process.argv.slice(2),
  ],
  { stdin: "inherit", stdout: "inherit", stderr: "inherit" },
);

process.once("SIGINT", () => child.kill("SIGINT"));

process.once("SIGTERM", () => child.kill("SIGTERM"));

process.exitCode = await child.exited;
