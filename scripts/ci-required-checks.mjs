export function externalCheckResults(rules, checks, statuses = []) {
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
      const status = !required.integration_id
        ? statuses.find((status) => status.context === required.context)
        : undefined;
      return {
        name: required.context,
        appId: required.integration_id,
        state:
          !check && status
            ? status.state === "success"
              ? "passed"
              : status.state === "pending"
                ? "pending"
                : "failed"
            : !check || check.status !== "completed"
              ? "pending"
              : ["success", "neutral"].includes(check.conclusion)
                ? "passed"
                : "failed",
      };
    });
}
