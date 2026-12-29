export const secret=/(?:-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:github_pat_|gh[pousr]_|glpat-|xox[baprs]-|sk-(?:proj-)?)[a-zA-Z0-9_-]{6,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[\w-]{8,}\.[\w-]{6,}\.|(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|authorization)["']?\s*[:=]\s*\S|\bbearer\s+\S+|\b[a-z]+:\/\/[^\s/@]+@)/i;

export function* displayLines(text:string,root:string,preserveTabs=false){
  let pem=false;
  for(const line of text.split('\n')){
    if(/-----BEGIN [^-]*PRIVATE KEY-----/.test(line))pem=true;
    const hide=pem||secret.test(line)||/^[+ -]?[A-Za-z0-9+/]{60,}={0,2}$/.test(line);
    if(/-----END [^-]*PRIVATE KEY-----/.test(line))pem=false;
    yield hide?'[скрыто]':line.replaceAll(root,'.')
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,ch=>preserveTabs&&ch==='\t'?ch:' ');
  }
}
