import { Sandbox } from "../dist/index.js";

const baseUrl = process.env.JU_JAIL_BASE_URL;
if (!baseUrl) {
  throw new Error("Set JU_JAIL_BASE_URL to an HTTPS Sandbox API origin");
}

const options = {
  baseUrl,
  timeoutMs: 135_000,
  templateId: "base",
  ttlSeconds: 60,
};
if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
  options.cloudflareAccess = {
    clientId: process.env.CF_ACCESS_CLIENT_ID,
    clientSecret: process.env.CF_ACCESS_CLIENT_SECRET,
  };
}

const sandbox = await Sandbox.create(options);
try {
  await sandbox.writeFile("hello.txt", "Olá do Ju-Jail\n");
  const result = await sandbox.runCommand("/bin/cat", [
    "/run/ju-jail-files/workspace/hello.txt",
  ]);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
} finally {
  await sandbox.stop();
}
