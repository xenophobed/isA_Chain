const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("ISAAgentLeaseRegistry - Audit Anchoring", function () {
  let registry;
  let owner;
  let user;

  beforeEach(async function () {
    [owner, user] = await ethers.getSigners();
    const ISAAgentLeaseRegistry = await ethers.getContractFactory("ISAAgentLeaseRegistry");
    registry = await ISAAgentLeaseRegistry.deploy();
    await registry.deployed();
  });

  it("should anchor an audit batch and verify Merkle inclusion proof", async function () {
    const batchId = ethers.utils.keccak256(ethers.utils.toUtf8Bytes("batch-test-001"));

    // Two leaves: L1 and L2
    const leaf1 = ethers.utils.keccak256(ethers.utils.toUtf8Bytes("tx-event-1"));
    const leaf2 = ethers.utils.keccak256(ethers.utils.toUtf8Bytes("tx-event-2"));

    // Sorted pair hashing matching verifyAuditProof:
    let root;
    if (leaf1 <= leaf2) {
      root = ethers.utils.keccak256(ethers.utils.concat([leaf1, leaf2]));
    } else {
      root = ethers.utils.keccak256(ethers.utils.concat([leaf2, leaf1]));
    }

    const tx = await registry.anchorAuditBatch(batchId, root, 2, "gcp-production-us-central1");
    await expect(tx)
      .to.emit(registry, "AuditBatchAnchored");

    expect(await registry.getAuditBatchCount()).to.equal(1);

    // Verify proof for leaf1 (sibling is leaf2)
    const proof1 = [leaf2];
    const isValid1 = await registry.verifyAuditProof(batchId, leaf1, proof1);
    expect(isValid1).to.be.true;

    // Verify proof for leaf2 (sibling is leaf1)
    const proof2 = [leaf1];
    const isValid2 = await registry.verifyAuditProof(batchId, leaf2, proof2);
    expect(isValid2).to.be.true;

    // Reject invalid proof
    const fakeLeaf = ethers.utils.keccak256(ethers.utils.toUtf8Bytes("fake-event"));
    const isFakeValid = await registry.verifyAuditProof(batchId, fakeLeaf, proof1);
    expect(isFakeValid).to.be.false;
  });

  it("rejects non-owner audit batch anchoring", async function () {
    const batchId = ethers.utils.keccak256(ethers.utils.toUtf8Bytes("batch-test-002"));
    const root = ethers.utils.keccak256(ethers.utils.toUtf8Bytes("root-002"));

    await expect(
      registry.connect(user).anchorAuditBatch(batchId, root, 1, "test-cluster")
    ).to.be.revertedWith("Caller is not the contract owner");
  });

  it("anchors robotic physical execution receipts and verifies inclusion proof (#93)", async function () {
    const batchId = ethers.utils.keccak256(ethers.utils.toUtf8Bytes("robot-batch-orca-01"));

    // Telemetry execution receipts from isa_robot:
    const receipt1 = JSON.stringify({
      operation_id: "op-robot-move-1",
      device_id: "orca-hand-eth-01",
      action: "move_joint:index_mcp_flexion",
      status: "completed",
      duration_ms: 152.4,
      lease_id: "0x7f83b1657ff1fc53b92dc18148a1d65dfc2d4b1fa3d677284addd200126d9069",
      completion_verified: true,
    });
    const receipt2 = JSON.stringify({
      operation_id: "op-robot-grasp-2",
      device_id: "orca-hand-eth-01",
      action: "grasp:power",
      status: "completed",
      duration_ms: 320.1,
      lease_id: "0x7f83b1657ff1fc53b92dc18148a1d65dfc2d4b1fa3d677284addd200126d9069",
      completion_verified: true,
    });

    const leaf1 = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(receipt1));
    const leaf2 = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(receipt2));

    let root;
    if (leaf1 <= leaf2) {
      root = ethers.utils.keccak256(ethers.utils.concat([leaf1, leaf2]));
    } else {
      root = ethers.utils.keccak256(ethers.utils.concat([leaf2, leaf1]));
    }

    const tx = await registry.anchorAuditBatch(batchId, root, 2, "sn-robotics-cluster-01");
    await expect(tx).to.emit(registry, "AuditBatchAnchored");

    // Verify proof for robotic receipt1
    const proof1 = [leaf2];
    const isVerified = await registry.verifyAuditProof(batchId, leaf1, proof1);
    expect(isVerified).to.be.true;

    // Verify proof for robotic receipt2
    const proof2 = [leaf1];
    const isVerified2 = await registry.verifyAuditProof(batchId, leaf2, proof2);
    expect(isVerified2).to.be.true;
  });
});

describe("ISAAgentLeaseRegistry - Lease Payment Domain Enforcement", function () {
  let registry;
  let owner;
  let hardwareWallet;

  const did = "did:isa:0x1111111111111111111111111111111111111111";
  const makeLeaseId = (label) => ethers.utils.keccak256(ethers.utils.toUtf8Bytes(label));

  beforeEach(async function () {
    [owner, hardwareWallet] = await ethers.getSigners();
    const ISAAgentLeaseRegistry = await ethers.getContractFactory("ISAAgentLeaseRegistry");
    registry = await ISAAgentLeaseRegistry.deploy();
    await registry.deployed();
  });

  it("allows payment to an exact allowed domain and increments spentBudget", async function () {
    const leaseId = makeLeaseId("lease-exact-allowed");
    await registry.grantSmartAccountLease(
      leaseId,
      did,
      hardwareWallet.address,
      3600,
      "pay:autonomous",
      1000,
      "approved.example"
    );

    const tx = await registry.recordLeasePayment(leaseId, did, 250, "approved.example");
    await expect(tx).to.emit(registry, "LeasePaymentExecuted");

    const lease = await registry.leases(leaseId);
    expect(lease.spentBudget).to.equal(250);
  });

  it("supports comma-separated allowlists with whitespace, case-insensitivity, and subdomains", async function () {
    const leaseId = makeLeaseId("lease-csv-allowed");
    await registry.grantSmartAccountLease(
      leaseId,
      did,
      hardwareWallet.address,
      3600,
      "pay:autonomous",
      1000,
      " approved.example , Backup.Example "
    );

    await registry.recordLeasePayment(leaseId, did, 100, "APPROVED.EXAMPLE");
    await registry.recordLeasePayment(leaseId, did, 150, "api.approved.example");
    await registry.recordLeasePayment(leaseId, did, 200, "Sub.backup.example");

    const lease = await registry.leases(leaseId);
    expect(lease.spentBudget).to.equal(450);
  });

  it("reverts for disallowed domains and does not increment spentBudget", async function () {
    const leaseId = makeLeaseId("lease-disallowed");
    await registry.grantSmartAccountLease(
      leaseId,
      did,
      hardwareWallet.address,
      3600,
      "pay:autonomous",
      1000,
      "approved.example"
    );

    await registry.recordLeasePayment(leaseId, did, 200, "approved.example");

    const disallowedDomains = [
      "evil.example",
      "evil-approved.example",
      "approved.example.evil.com",
      ".approved.example",
      "sub..approved.example",
      "https://api.approved.example",
      "evil.com@api.approved.example",
      "evil.com/x.approved.example",
      "approved.example,evil.example",
      "",
      "   ",
    ];

    for (const domain of disallowedDomains) {
      await expect(
        registry.recordLeasePayment(leaseId, did, 100, domain)
      ).to.be.revertedWith("DomainUnauthorized: targetDomain not in allowedDomains");
    }

    const lease = await registry.leases(leaseId);
    expect(lease.spentBudget).to.equal(200);
  });

  it("fails closed when allowedDomains is empty or contains only delimiters/whitespace", async function () {
    const emptyLeaseId = makeLeaseId("lease-empty-domains");
    await registry.grantSmartAccountLease(
      emptyLeaseId,
      did,
      hardwareWallet.address,
      3600,
      "pay:autonomous",
      1000,
      ""
    );

    await expect(
      registry.recordLeasePayment(emptyLeaseId, did, 100, "approved.example")
    ).to.be.revertedWith("DomainUnauthorized: targetDomain not in allowedDomains");
    expect((await registry.leases(emptyLeaseId)).spentBudget).to.equal(0);

    const delimOnlyLeaseId = makeLeaseId("lease-delim-only-domains");
    await registry.grantSmartAccountLease(
      delimOnlyLeaseId,
      did,
      hardwareWallet.address,
      3600,
      "pay:autonomous",
      1000,
      " , , "
    );

    await expect(
      registry.recordLeasePayment(delimOnlyLeaseId, did, 100, "approved.example")
    ).to.be.revertedWith("DomainUnauthorized: targetDomain not in allowedDomains");
    expect((await registry.leases(delimOnlyLeaseId)).spentBudget).to.equal(0);

    const leadingDotLeaseId = makeLeaseId("lease-leading-dot-domain");
    await registry.grantSmartAccountLease(
      leadingDotLeaseId,
      did,
      hardwareWallet.address,
      3600,
      "pay:autonomous",
      1000,
      ".approved.example"
    );

    await expect(
      registry.recordLeasePayment(leadingDotLeaseId, did, 100, "api.approved.example")
    ).to.be.revertedWith("DomainUnauthorized: targetDomain not in allowedDomains");
    expect((await registry.leases(leadingDotLeaseId)).spentBudget).to.equal(0);
  });

  it("allows any non-empty domain when allowedDomains explicitly includes wildcard '*'", async function () {
    const wildcardLeaseId = makeLeaseId("lease-wildcard");
    await registry.grantSmartAccountLease(
      wildcardLeaseId,
      did,
      hardwareWallet.address,
      3600,
      "pay:autonomous",
      1000,
      "*"
    );

    await registry.recordLeasePayment(wildcardLeaseId, did, 300, "any.domain.example");
    expect((await registry.leases(wildcardLeaseId)).spentBudget).to.equal(300);

    await expect(
      registry.recordLeasePayment(wildcardLeaseId, did, 100, "")
    ).to.be.revertedWith("DomainUnauthorized: targetDomain not in allowedDomains");
    expect((await registry.leases(wildcardLeaseId)).spentBudget).to.equal(300);

    const basicLeaseId = makeLeaseId("lease-basic-wildcard");
    await registry.grantLease(basicLeaseId, did, hardwareWallet.address, 3600, "mcp:exec");
    await expect(
      registry.recordLeasePayment(basicLeaseId, did, 1, "any.domain.example")
    ).to.be.revertedWith("BudgetExceeded: payment exceeds maxAutonomousBudget");
  });
});
