console.error(
  "Retired: this legacy migration script is disabled and cannot connect to any database. Use the reviewed migration runner only after its documented readiness requirements are met."
);
process.exitCode = 1;
