export default {
  extends: ["@commitlint/config-conventional"],
  defaultIgnores: true,
  // Dependabot bump bodies list URLs longer than 100 characters.
  ignores: [(message) => /^chore\(deps(-dev)?\): bump /.test(message)],
};
