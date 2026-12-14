# Mockingbird, Testcontainers and LocalStack for TypeScript integration tests

Start with the failure you want the test to catch. A database migration, a retry after an API error and an AWS deployment exercise different parts of a system.

| Tool | What runs | Example reason to choose it |
| --- | --- | --- |
| [Mockingbird](https://mockingbird.codes/why) | TypeScript emulators in-process or on local ports | Reset several supported dependencies between tests |
| [Testcontainers for Node.js](https://node.testcontainers.org/) | Dependencies packaged as containers | Execute a migration on a specific PostgreSQL image |
| [LocalStack](https://docs.localstack.cloud/aws/getting-started/installation/) | A local AWS environment | Exercise a workflow spanning supported AWS services |

## Compare one workload at a time

For a database test, run the same migration, insert and query through each applicable setup. For an object storage test, upload the same bytes and verify the download. First confirm that the assertions and expected failures match.

Measure cold startup separately from repeated test runs. Record dependency versions, runner hardware, image cache state, worker count and whether the timing includes setup and teardown. Repeat each configuration and publish the raw samples with the median. Treat unsupported behavior as a coverage gap.

## Keep the right checks in CI

Use fast local tests for the operations the emulator covers. Run the real engine when the test depends on engine-specific behavior. Keep a small live check for cloud configuration and permissions.

[Mockingbird operation coverage](https://mockingbird.codes/coverage) · [Testcontainers modules](https://node.testcontainers.org/) · [LocalStack service coverage](https://docs.localstack.cloud/aws/services/)

The [parallel PostgreSQL guide](PARALLEL_POSTGRES.md) includes a reproducible startup and
query benchmark against PGlite and PostgreSQL running under Docker Compose.
