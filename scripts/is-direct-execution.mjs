import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function isDirectExecution(moduleUrl, argvPath = process.argv[1]) {
  if (typeof argvPath !== 'string' || !argvPath.trim()) return false;
  return moduleUrl === pathToFileURL(resolve(argvPath)).href;
}
