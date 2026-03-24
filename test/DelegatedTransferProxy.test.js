const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("DelegatedTransferProxy", function () {
  let proxy, usdt, usdc;
  let owner, feePayer, feeRecipient, operatorB1, operatorB2, holderC1, holderC2, recipient;
  const FEE_RATE = 100; // 1%

  beforeEach(async function () {
    [owner, feePayer, feeRecipient, operatorB1, operatorB2, holderC1, holderC2, recipient] =
      await ethers.getSigners();

    // 部署 Mock USDT (6 decimals) 和 USDC (6 decimals)
    const MockERC20 = await ethers.getContractFactory("MockERC20");
    usdt = await MockERC20.deploy("Tether USD", "USDT", 6);
    usdc = await MockERC20.deploy("USD Coin", "USDC", 6);

    // 部署代理合约
    const Proxy = await ethers.getContractFactory("DelegatedTransferProxy");
    proxy = await Proxy.deploy(feePayer.address, feeRecipient.address, FEE_RATE);

    // 添加支持的代币
    await proxy.setSupportedToken(await usdt.getAddress(), true);
    await proxy.setSupportedToken(await usdc.getAddress(), true);

    // 给各方铸造代币
    const amount = 1000000n * 10n ** 6n; // 1,000,000 USDT/USDC
    await usdt.mint(holderC1.address, amount);
    await usdt.mint(holderC2.address, amount);
    await usdt.mint(feePayer.address, amount);
    await usdc.mint(holderC1.address, amount);
    await usdc.mint(feePayer.address, amount);
  });

  describe("Deployment", function () {
    it("should set correct initial values", async function () {
      expect(await proxy.feePayer()).to.equal(feePayer.address);
      expect(await proxy.feeRecipient()).to.equal(feeRecipient.address);
      expect(await proxy.feeRate()).to.equal(FEE_RATE);
    });

    it("should reject zero fee payer", async function () {
      const Proxy = await ethers.getContractFactory("DelegatedTransferProxy");
      await expect(
        Proxy.deploy(ethers.ZeroAddress, feeRecipient.address, FEE_RATE)
      ).to.be.revertedWith("Fee payer cannot be zero address");
    });
  });

  describe("Operator Management", function () {
    it("C1 sets B1, C2 sets B2", async function () {
      await proxy.connect(holderC1).setOperator(operatorB1.address);
      await proxy.connect(holderC2).setOperator(operatorB2.address);

      expect(await proxy.getOperator(holderC1.address)).to.equal(operatorB1.address);
      expect(await proxy.getOperator(holderC2.address)).to.equal(operatorB2.address);
    });

    it("C can remove operator", async function () {
      await proxy.connect(holderC1).setOperator(operatorB1.address);
      await proxy.connect(holderC1).removeOperator();
      expect(await proxy.getOperator(holderC1.address)).to.equal(ethers.ZeroAddress);
    });

    it("rejects zero address operator", async function () {
      await expect(
        proxy.connect(holderC1).setOperator(ethers.ZeroAddress)
      ).to.be.revertedWith("Operator cannot be zero address");
    });

    it("rejects self as operator", async function () {
      await expect(
        proxy.connect(holderC1).setOperator(holderC1.address)
      ).to.be.revertedWith("Cannot set self as operator");
    });
  });

  describe("Fee Deposit / Withdraw", function () {
    it("A deposits fee tokens", async function () {
      const depositAmount = 10000n * 10n ** 6n;
      const usdtAddr = await usdt.getAddress();

      await usdt.connect(feePayer).approve(await proxy.getAddress(), depositAmount);
      await proxy.connect(feePayer).depositFee(usdtAddr, depositAmount);

      expect(await proxy.getFeeDeposit(feePayer.address, usdtAddr)).to.equal(depositAmount);
    });

    it("A withdraws fee tokens", async function () {
      const depositAmount = 10000n * 10n ** 6n;
      const usdtAddr = await usdt.getAddress();

      await usdt.connect(feePayer).approve(await proxy.getAddress(), depositAmount);
      await proxy.connect(feePayer).depositFee(usdtAddr, depositAmount);
      await proxy.connect(feePayer).withdrawFee(usdtAddr, depositAmount);

      expect(await proxy.getFeeDeposit(feePayer.address, usdtAddr)).to.equal(0);
    });

    it("rejects unsupported token deposit", async function () {
      await expect(
        proxy.connect(feePayer).depositFee(recipient.address, 1000)
      ).to.be.revertedWith("Token not supported");
    });
  });

  describe("Delegated Transfer", function () {
    const transferAmount = 10000n * 10n ** 6n; // 10,000 USDT
    const expectedFee = transferAmount * BigInt(FEE_RATE) / 10000n; // 100 USDT

    beforeEach(async function () {
      const proxyAddr = await proxy.getAddress();
      const usdtAddr = await usdt.getAddress();

      // C1 设置 B1 为操作者
      await proxy.connect(holderC1).setOperator(operatorB1.address);
      // C1 授权合约转移 USDT
      await usdt.connect(holderC1).approve(proxyAddr, transferAmount);
      // A 存入手续费
      await usdt.connect(feePayer).approve(proxyAddr, expectedFee * 10n);
      await proxy.connect(feePayer).depositFee(usdtAddr, expectedFee * 10n);
    });

    it("B1 transfers C1's USDT, fee paid by A", async function () {
      const usdtAddr = await usdt.getAddress();

      const feeRecipientBefore = await usdt.balanceOf(feeRecipient.address);
      const c1Before = await usdt.balanceOf(holderC1.address);
      const recipientBefore = await usdt.balanceOf(recipient.address);
      const feeDepositBefore = await proxy.getFeeDeposit(feePayer.address, usdtAddr);

      await expect(
        proxy.connect(operatorB1).delegatedTransfer(
          usdtAddr, holderC1.address, recipient.address, transferAmount
        )
      ).to.emit(proxy, "DelegatedTransferExecuted");

      // C1 余额减少转账金额
      expect(await usdt.balanceOf(holderC1.address)).to.equal(c1Before - transferAmount);
      // 接收方收到完整金额
      expect(await usdt.balanceOf(recipient.address)).to.equal(recipientBefore + transferAmount);
      // feeRecipient 收到手续费
      expect(await usdt.balanceOf(feeRecipient.address)).to.equal(feeRecipientBefore + expectedFee);
      // A 的存款减少
      expect(await proxy.getFeeDeposit(feePayer.address, usdtAddr)).to.equal(
        feeDepositBefore - expectedFee
      );
    });

    it("rejects non-operator caller", async function () {
      const usdtAddr = await usdt.getAddress();
      await expect(
        proxy.connect(holderC2).delegatedTransfer(
          usdtAddr, holderC1.address, recipient.address, transferAmount
        )
      ).to.be.revertedWith("Caller is not the delegated operator");
    });

    it("rejects unsupported token", async function () {
      await expect(
        proxy.connect(operatorB1).delegatedTransfer(
          recipient.address, holderC1.address, recipient.address, transferAmount
        )
      ).to.be.revertedWith("Token not supported");
    });

    it("rejects when fee deposit insufficient", async function () {
      const usdtAddr = await usdt.getAddress();
      // 提取所有手续费存款
      const deposit = await proxy.getFeeDeposit(feePayer.address, usdtAddr);
      await proxy.connect(feePayer).withdrawFee(usdtAddr, deposit);

      await expect(
        proxy.connect(operatorB1).delegatedTransfer(
          usdtAddr, holderC1.address, recipient.address, transferAmount
        )
      ).to.be.revertedWith("Insufficient fee deposit from fee payer");
    });

    it("multiple C's with different B's - all fees from A", async function () {
      const proxyAddr = await proxy.getAddress();
      const usdtAddr = await usdt.getAddress();

      // C2 设置 B2，授权合约
      await proxy.connect(holderC2).setOperator(operatorB2.address);
      await usdt.connect(holderC2).approve(proxyAddr, transferAmount);

      const feeDepositBefore = await proxy.getFeeDeposit(feePayer.address, usdtAddr);

      // B1 代 C1 转账
      await proxy.connect(operatorB1).delegatedTransfer(
        usdtAddr, holderC1.address, recipient.address, transferAmount
      );
      // B2 代 C2 转账
      await proxy.connect(operatorB2).delegatedTransfer(
        usdtAddr, holderC2.address, recipient.address, transferAmount
      );

      // A 的存款减少了两笔手续费
      expect(await proxy.getFeeDeposit(feePayer.address, usdtAddr)).to.equal(
        feeDepositBefore - expectedFee * 2n
      );
    });
  });

  describe("Admin Functions", function () {
    it("owner can update fee payer", async function () {
      await proxy.setFeePayer(operatorB1.address);
      expect(await proxy.feePayer()).to.equal(operatorB1.address);
    });

    it("owner can update fee rate", async function () {
      await proxy.setFeeRate(200);
      expect(await proxy.feeRate()).to.equal(200);
    });

    it("owner can update fee recipient", async function () {
      await proxy.setFeeRecipient(operatorB1.address);
      expect(await proxy.feeRecipient()).to.equal(operatorB1.address);
    });

    it("non-owner cannot update settings", async function () {
      await expect(
        proxy.connect(holderC1).setFeePayer(holderC1.address)
      ).to.be.revertedWithCustomError(proxy, "OwnableUnauthorizedAccount");
    });
  });
});
