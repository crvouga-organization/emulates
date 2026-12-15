# AWS emulator coverage and parity status

Check which AWS emulators implement operations and which have verified vendor parity.

Implemented services have local transport and state tests. Scaffolds reject vendor operations. The integration did not include a new LocalStack or live AWS run. `bun run parity` fails if the scenario or local oracle is missing.

| Service | Status |
| --- | --- |
| acm | Operations implemented; vendor parity unverified |
| apigateway | Operations implemented; vendor parity unverified |
| cloudcontrol | Transport scaffold; no vendor operations implemented |
| cloudformation | Transport scaffold; no vendor operations implemented |
| cloudwatch | Operations implemented; vendor parity unverified |
| cloudwatch-logs | Operations implemented; vendor parity unverified |
| config | Transport scaffold; no vendor operations implemented |
| dynamodb-streams | Transport scaffold; no vendor operations implemented |
| ec2 | Transport scaffold; no vendor operations implemented |
| elasticsearch | Transport scaffold; no vendor operations implemented |
| eventbridge | Operations implemented; vendor parity unverified |
| firehose | Operations implemented; vendor parity unverified |
| iam | Operations implemented; vendor parity unverified |
| kinesis | Operations implemented; vendor parity unverified |
| kms | Operations implemented; vendor parity unverified |
| lambda | Operations implemented; vendor parity unverified |
| opensearch | Transport scaffold; no vendor operations implemented |
| redshift | Transport scaffold; no vendor operations implemented |
| resource-groups | Operations implemented; vendor parity unverified |
| resource-groups-tagging-api | Operations implemented; vendor parity unverified |
| route53 | Transport scaffold; no vendor operations implemented |
| route53resolver | Transport scaffold; no vendor operations implemented |
| s3-control | Transport scaffold; no vendor operations implemented |
| scheduler | Operations implemented; vendor parity unverified |
| ses | Operations implemented; vendor parity unverified |
| sns | Operations implemented; vendor parity unverified |
| ssm | Operations implemented; vendor parity unverified |
| sts | Operations implemented; vendor parity unverified |
| support | Transport scaffold; no vendor operations implemented |
| swf | Transport scaffold; no vendor operations implemented |

EventBridge preserves its default seeded discovery runtime and exposes the broader operations separately through `createAwsRuntime`. Read-only envelope probes compare top-level SDK output types only. They do not establish write behavior, resource fidelity, quotas, IAM enforcement, or full vendor parity.
