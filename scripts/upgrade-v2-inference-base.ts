import { readFileSync, writeFileSync } from "node:fs";
import { network } from "hardhat";

const { ethers } = await network.connect();

const DEPLOYMENT_FILE = "deployments/base-v2.json";

async function main() {
  const deployment = JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8"));
  const [deployer] = await ethers.getSigners();
  const provider = ethers.provider;
  const networkInfo = await provider.getNetwork();

  if (networkInfo.chainId !== 8453n || deployment.chainId !== "8453") {
    throw new Error("refusing to upgrade outside Base mainnet");
  }

  const wallet = await ethers.getContractAt("GPULeaseWalletV2", deployment.wallet);
  const oldLease = await ethers.getContractAt("GPULeaseV2", deployment.lease);
  const token = new ethers.Contract(
    deployment.usdc,
    ["function balanceOf(address account) view returns (uint256)"],
    provider,
  );

  const [
    walletOwner,
    leaseOwner,
    currentManager,
    leaseCount,
    platformFee,
    treasuryId,
    settlementOperator,
    referralManager,
    accountedBefore,
    tokenBalanceBefore,
  ] = await Promise.all([
    wallet.owner(),
    oldLease.owner(),
    wallet.leaseManager(),
    oldLease.leaseCount(),
    oldLease.platformFeePercentage(),
    oldLease.treasuryId(),
    oldLease.settlementOperator(),
    oldLease.referralManager(),
    wallet.accountedBalance(),
    token.balanceOf(deployment.wallet),
  ]);

  const expectedOwner = deployer.address.toLowerCase();
  if (walletOwner.toLowerCase() !== expectedOwner) {
    throw new Error(`deployer is not wallet owner: ${walletOwner}`);
  }
  if (leaseOwner.toLowerCase() !== expectedOwner) {
    throw new Error(`deployer is not GPULease owner: ${leaseOwner}`);
  }
  if (currentManager.toLowerCase() !== deployment.lease.toLowerCase()) {
    throw new Error(`unexpected wallet lease manager: ${currentManager}`);
  }
  if (accountedBefore !== tokenBalanceBefore) {
    throw new Error(
      `wallet is insolvent before upgrade: ${accountedBefore} != ${tokenBalanceBefore}`,
    );
  }

  const feeAccountIds = new Set<string>();
  for (let leaseId = 0n; leaseId < leaseCount; leaseId += 1n) {
    const item = await oldLease.leases(leaseId);
    if (item.active && !item.completed) {
      throw new Error(`active lease prevents upgrade: ${leaseId}`);
    }
    feeAccountIds.add(item.userId);
    feeAccountIds.add(item.providerId);
  }
  for (const accountId of (process.env.EXTRA_FEE_ACCOUNT_IDS ?? "").split(",")) {
    if (accountId.trim()) feeAccountIds.add(accountId.trim());
  }

  const feeOverrides: Array<{ accountId: string; feePercentage: bigint }> = [];
  for (const accountId of feeAccountIds) {
    if (await oldLease.hasCustomUserFee(accountId)) {
      feeOverrides.push({
        accountId,
        feePercentage: await oldLease.userFeePercentage(accountId),
      });
    }
  }

  console.log("Deploying inference-enabled GPULeaseV2 from:", deployer.address);
  console.log("Existing wallet:", deployment.wallet);
  console.log("Previous GPULeaseV2:", deployment.lease);
  console.log("Checked leases:", leaseCount.toString(), "(0 active)");
  console.log("Custom fee overrides:", feeOverrides.length);
  console.log("Inference operator:", leaseOwner);

  const Lease = await ethers.getContractFactory("GPULeaseV2");
  const newLease = await Lease.deploy(deployment.wallet, treasuryId);
  await newLease.waitForDeployment();
  const newLeaseAddress = await newLease.getAddress();
  const deploymentTx = newLease.deploymentTransaction();
  const deploymentReceipt = await deploymentTx?.wait(1);

  const configurationTxs: Record<string, string> = {};
  if (platformFee !== 10n) {
    const tx = await newLease.setPlatformFee(platformFee);
    await tx.wait(1);
    configurationTxs.setPlatformFee = tx.hash;
  }
  if (referralManager !== ethers.ZeroAddress) {
    const tx = await newLease.setReferralManager(referralManager);
    await tx.wait(1);
    configurationTxs.setReferralManager = tx.hash;
  }
  if (settlementOperator.toLowerCase() !== deployer.address.toLowerCase()) {
    const tx = await newLease.setSettlementOperator(settlementOperator);
    await tx.wait(1);
    configurationTxs.setSettlementOperator = tx.hash;
  }
  if (leaseOwner.toLowerCase() !== deployer.address.toLowerCase()) {
    const tx = await newLease.setInferenceOperator(leaseOwner);
    await tx.wait(1);
    configurationTxs.setInferenceOperator = tx.hash;
  }
  for (const override of feeOverrides) {
    const tx = await newLease.setUserFee(
      override.accountId,
      override.feePercentage,
    );
    await tx.wait(1);
    configurationTxs[`setUserFee:${override.accountId}`] = tx.hash;
  }

  const managerTx = await wallet.setLeaseManager(newLeaseAddress);
  const managerReceipt = await managerTx.wait(1);

  const [
    verifiedManager,
    configuredOwner,
    configuredWallet,
    configuredTreasury,
    configuredFee,
    configuredSettlementOperator,
    configuredInferenceOperator,
    configuredReferral,
    accountedAfter,
    tokenBalanceAfter,
  ] = await Promise.all([
    wallet.leaseManager(),
    newLease.owner(),
    newLease.wallet(),
    newLease.treasuryId(),
    newLease.platformFeePercentage(),
    newLease.settlementOperator(),
    newLease.inferenceOperator(),
    newLease.referralManager(),
    wallet.accountedBalance(),
    token.balanceOf(deployment.wallet),
  ]);

  const addressChecks = [
    ["wallet lease manager", verifiedManager, newLeaseAddress],
    ["lease owner", configuredOwner, leaseOwner],
    ["lease wallet", configuredWallet, deployment.wallet],
    ["settlement operator", configuredSettlementOperator, settlementOperator],
    ["inference operator", configuredInferenceOperator, leaseOwner],
    ["referral manager", configuredReferral, referralManager],
  ];
  for (const [label, actual, expected] of addressChecks) {
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(`${label} mismatch: ${actual} != ${expected}`);
    }
  }
  if (configuredTreasury !== treasuryId) {
    throw new Error(`treasury mismatch: ${configuredTreasury} != ${treasuryId}`);
  }
  if (configuredFee !== platformFee) {
    throw new Error(`platform fee mismatch: ${configuredFee} != ${platformFee}`);
  }
  if (accountedAfter !== accountedBefore || tokenBalanceAfter !== tokenBalanceBefore) {
    throw new Error("wallet balances changed during GPULeaseV2 upgrade");
  }

  const upgradedAt = new Date().toISOString();
  const nextDeployment = {
    ...deployment,
    leaseHistory: [
      ...(deployment.leaseHistory ?? []),
      {
        address: deployment.lease,
        deploymentTx: deployment.leaseDeploymentTx,
        replacedAt: upgradedAt,
        finalLeaseCount: leaseCount.toString(),
      },
    ],
    lease: newLeaseAddress,
    leaseDeploymentTx: deploymentTx?.hash,
    leaseDeploymentBlock: deploymentReceipt?.blockNumber,
    previousLease: deployment.lease,
    previousLeaseCount: leaseCount.toString(),
    inferenceOperator: configuredInferenceOperator,
    leaseManagerUpgradeTx: managerTx.hash,
    leaseManagerUpgradeBlock: managerReceipt?.blockNumber,
    leaseConfigurationTxs: configurationTxs,
    upgradedAt,
  };
  writeFileSync(DEPLOYMENT_FILE, `${JSON.stringify(nextDeployment, null, 2)}\n`);

  console.log(JSON.stringify({
    chainId: networkInfo.chainId.toString(),
    previousLease: deployment.lease,
    lease: newLeaseAddress,
    leaseDeploymentTx: deploymentTx?.hash,
    leaseDeploymentBlock: deploymentReceipt?.blockNumber,
    leaseManagerUpgradeTx: managerTx.hash,
    leaseManagerUpgradeBlock: managerReceipt?.blockNumber,
    wallet: deployment.wallet,
    treasuryId,
    owner: configuredOwner,
    settlementOperator: configuredSettlementOperator,
    inferenceOperator: configuredInferenceOperator,
    referralManager: configuredReferral,
    platformFee: configuredFee.toString(),
    previousLeaseCount: leaseCount.toString(),
    activeLeases: 0,
    accountedBalance: accountedAfter.toString(),
    tokenBalance: tokenBalanceAfter.toString(),
    status: "ok",
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
