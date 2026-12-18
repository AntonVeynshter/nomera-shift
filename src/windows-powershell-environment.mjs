import path from 'node:path';

const WINDOWS_POWERSHELL = /\\(?:System32|SysWOW64|Sysnative)\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i;

// An intermediate Node process inherits PowerShell 7's module paths. Omitting
// PSModulePath lets Windows PowerShell reconstruct its own paths at startup,
// including with -NoProfile. Only the concrete Windows PowerShell child changes.
// https://learn.microsoft.com/powershell/module/microsoft.powershell.core/about/about_psmodulepath
export function windowsPowerShellEnvironment(executable, inherited = process.env) {
  const environment = { ...inherited };
  if (process.platform !== 'win32' || !path.win32.isAbsolute(executable) ||
      !WINDOWS_POWERSHELL.test(path.win32.normalize(executable))) return environment;
  for (const name of Object.keys(environment)) {
    if (name.toLowerCase() === 'psmodulepath') delete environment[name];
  }
  return environment;
}
