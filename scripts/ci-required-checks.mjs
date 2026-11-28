export function externalCheckResults(rules, checks) {
  return rules
    .filter((rule) => rule.type === "required_status_checks")
    .flatMap((rule) => rule.parameters.required_status_checks)
    .filter(
      (required) =>
        !(
          required.context === "test" &&
          (!required.integration_id || required.integration_id === 15368)
        ),
    )
    .map((required) => {
      const check = checks.find(
        (check) =>
          check.name === required.context &&
          (!required.integration_id ||
            check.app?.id === required.integration_id),
      );
      return {
        name: required.context,
        appId: required.integration_id,
        state:
          !check || check.status !== "completed"
            ? "pending"
            : ["success", "neutral"].includes(check.conclusion)
              ? "passed"
              : "failed",
      };
    });
}
