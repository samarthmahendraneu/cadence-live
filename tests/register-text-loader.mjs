import { register } from "node:module";

const loaderCode = `
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export async function load(url, context, nextLoad) {
  if (url.endsWith(".html") || url.endsWith(".md") || url.endsWith(".py")) {
    const content = fs.readFileSync(fileURLToPath(url), "utf8");
    return {
      format: "module",
      shortCircuit: true,
      source: "export default " + JSON.stringify(content) + ";",
    };
  }
  return nextLoad(url, context);
}
`;

register(`data:text/javascript;base64,${Buffer.from(loaderCode).toString("base64")}`);
