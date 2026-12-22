import { appendFile } from "node:fs/promises";

const host = process.env.RUNNER_HOST?.trim();
const mapped = JSON.parse(process.env.MAPPED_PORTS_JSON || "{}");
const sshPort = Number(mapped["22"]?.host);
const tlsPort = Number(mapped["443"]?.host);
const caCertPath = process.env.CA_CERT_PATH?.trim();
if (
  !host ||
  !Number.isInteger(sshPort) ||
  !Number.isInteger(tlsPort) ||
  !caCertPath
) {
  throw new Error(
    "Deployment must return host IPv4 plus exact SSH and TLS port mappings",
  );
}
// Some nodes report the address they have in their own network. Nothing
// outside it can reach the VM there, and waiting for SSH would take 25 minutes
// to say so.
if (
  /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/u.test(
    host,
  )
) {
  throw new Error(
    `The node reports ${host} as the VM's host address, which is private: the VM cannot be reached from here. Use another node.`,
  );
}
const origin = `https://${host}:${tlsPort}`;
await appendFile(
  process.env.GITHUB_OUTPUT,
  `ssh_port=${sshPort}\ntls_port=${tlsPort}\nws_endpoint=${origin.replace(/^https:/u, "wss:")}\nversion_url=${origin}/version\nca_cert_path=${caCertPath}\n`,
);
