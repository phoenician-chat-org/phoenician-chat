export function tokenize(line) {
  const tokens = [];
  const re = /"([^"]*)"|(\S+)/g;
  let match = re.exec(line);
  while (match !== null) {
    tokens.push(match[1] ?? match[2]);
    match = re.exec(line);
  }
  return tokens;
}
