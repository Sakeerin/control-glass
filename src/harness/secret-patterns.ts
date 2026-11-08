export const SECRET_TOKEN_PATTERN = /\b(?:sk-[a-zA-Z0-9_-]{20,}|github_pat_[a-zA-Z0-9_]{30,}|gh[pour]_[a-zA-Z0-9]{30,}|ghs_[a-zA-Z0-9_.-]{30,}|AKIA[0-9A-Z]{16})(?![a-zA-Z0-9_-])/;
export const PRIVATE_KEY_HEADER_PATTERN = /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/;
export const PRIVATE_KEY_BLOCK_PATTERN = /-----BEGIN ((?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/;
