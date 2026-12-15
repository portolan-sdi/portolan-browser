// Reads the build configuration: config.js, the file named by SB_CONFIG and the
// SB_* environment variables, in increasing priority. Shared by vite.config.js
// and helpers/social-prerender.js so both see the same catalogUrl, historyMode
// and pathPrefix.
import { accessSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import yargs from "yargs";

// Read JSON files using fs instead of require
const configSchema = JSON.parse(
  readFileSync(new URL("../config.schema.json", import.meta.url), "utf-8")
);
const isSchemaType = (schema, type) =>
  Array.isArray(schema.type) ? schema.type.includes(type) : (schema.type === type);

const optionsForType = (type) =>
  Object.entries(configSchema.properties)
    .filter(([, schema]) => isSchemaType(schema, type))
    .map(([key]) => key);

const defaultConfigPath = fileURLToPath(new URL("../config.js", import.meta.url));

// Parse an array-typed option from a single environment variable value.
// A full JSON array (e.g. '[{"label":"a","url":"b"}]') is used as-is, which
// allows arrays of objects. For convenience, a plain comma-separated list
// (e.g. 'en,de,fr') is also accepted and split into an array of strings.
const parseArrayEnv = (value) => {
  const raw = Array.isArray(value) ? value.join(" ") : String(value);
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }
  return trimmed
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
};

export const parseEnvConfig = (rawEnv) => {
  const envArgs = Object.entries(rawEnv)
    .filter(([key]) => key.startsWith("SB_") && key !== "SB_CONFIG")
    .flatMap(([key, value]) => [`--${key.slice(3)}`, value]);

  const env = yargs(envArgs)
    .parserConfiguration({ "camel-case-expansion": false })
    .boolean(optionsForType("boolean"))
    .number(optionsForType("number").concat(optionsForType("integer")))
    .option(
      Object.fromEntries([
        ...optionsForType("array").map((k) => [k, { coerce: parseArrayEnv }]),
        ...optionsForType("object").map((k) => [k, { coerce: JSON.parse }]),
      ])
    ).argv;

  delete env._;
  delete env.$0;

  return env;
};

export const resolveExternalConfigPath = (configFile) => {
  if (!configFile) {
    return defaultConfigPath;
  }

  const configPath = resolve(process.cwd(), configFile);

  try {
    accessSync(configPath);
  } catch {
    throw new Error(`The config file "${configFile}" could not be found.`);
  }

  return configPath;
};

/**
 * @param {Object} rawEnv - The environment, process.env plus any .env files
 * @returns {Promise<{config: Object, env: Object, externalConfigPath: string}>}
 */
export async function loadConfig(rawEnv) {
  const env = parseEnvConfig(rawEnv);
  const externalConfigPath = resolveExternalConfigPath(rawEnv.SB_CONFIG);
  const defaultConfig = (await import(pathToFileURL(defaultConfigPath).href)).default ?? {};
  const externalConfig = (await import(pathToFileURL(externalConfigPath).href)).default ?? {};
  const config = Object.assign({}, defaultConfig, externalConfig, env);
  return { config, env, externalConfigPath };
}
