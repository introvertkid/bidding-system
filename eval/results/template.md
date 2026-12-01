
# Evaluation Report - [Scenario ID]

## 1. Objective

- Scenario:
- Architecture pattern:
- Quality attribute:
- Requirement:
- Acceptance criteria:

## 2. Prediction (Before Execution)

- Expected result:
- Expected bottleneck:
- Rationale:

## 3. Test Environment

- Tester: Ly Nady
- Test date:
- Git commit:
- Operating system:
- Docker version:
- Node.js version:
- k6 version:
- Backend CPU: 1 core
- Backend RAM: 512 MB
- PostgreSQL CPU: 1 core
- PostgreSQL RAM: 512 MB
- Redis CPU: 0.5 core
- Redis RAM: 256 MB
- Architecture configuration:

## 4. Workload

- Concurrent viewers:
- Concurrent Socket.IO connections:
- Number of bidders:
- Bid requests per second:
- Read requests per second:
- Warm-up duration:
- Measurement duration:
- Number of runs: 3

## 5. Execution Procedure

1. Prepare the evaluation environment.
2. Seed test data.
3. Configure the evaluation scenario.
4. Warm up the system.
5. Execute the workload.
6. Collect raw metrics.
7. Verify database invariants.
8. Repeat the experiment.

## 6. Measurement Results

| Metric | Run 1 | Run 2 | Run 3 | Median | Min | Max | Target | Verdict |
|---|---|---|---|---|---|---|---|---|
| Read latency p50 (ms) | | | | | | | | |
| Read latency p95 (ms) | | | | | | | | |
| Read latency p99 (ms) | | | | | | | | |
| Bid latency p95 (ms) | | | | | | | | |
| Throughput (req/s) | | | | | | | | |
| HTTP error rate (%) | | | | | | | | |
| Bid rejection rate (%) | | | | | | | | |
| CPU utilization (%) | | | | | | | | |
| Memory usage (MB) | | | | | | | | |
| Realtime latency p95 (ms) | | | | | | | | |
| Event delivery rate (%) | | | | | | | | |

## 7. Database Invariants

| Invariant | Result | Evidence |
|---|---|---|
| I1 | | |
| I2 | | |
| I3 | | |
| I4 | | |
| I5 | | |
| I6 (if applicable) | | |

## 8. Raw Evidence

- k6 output:
- Socket.IO output:
- Docker resource metrics:
- PostgreSQL statistics:
- Redis statistics:
- SQL invariant results:
- Screenshots:

## 9. Analysis

### Observations

### Prediction vs. Actual Results

### Bottlenecks

### Architecture Trade-offs

### Threats to Validity

## 10. Conclusion

- Overall verdict: NOT EVALUATED
- Acceptance criteria satisfied:
- Acceptance criteria not satisfied:
- Recommendations:
