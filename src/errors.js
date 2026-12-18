/** An error whose message is written for the person at the terminal. */
export class UserError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'UserError';
    this.exitCode = exitCode;
  }
}

// An option whose value is a credential (review of 17 Dec 2026): an error that names the option
// never repeats the value, also not in the form --key=<value>.
const SECRET_OPTION = /^--?[a-z0-9-]*(key|token|secret|password|auth)[a-z0-9-]*$/i;

/** The arguments for an error message: the value of a credential option is "<hidden>". */
export function redactArgs(args = []) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i]);
    const eq = a.indexOf('=');
    if (a.startsWith('-') && eq > 0 && SECRET_OPTION.test(a.slice(0, eq))) out.push(`${a.slice(0, eq)}=<hidden>`);
    else if (SECRET_OPTION.test(a) && args[i + 1] !== undefined && !String(args[i + 1]).startsWith('-')) {
      out.push(a, '<hidden>');
      i += 1;
    } else out.push(a);
  }
  return out;
}
