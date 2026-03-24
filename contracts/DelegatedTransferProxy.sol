// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title DelegatedTransferProxy
 * @notice 委托转账代理合约：
 *   - C（代币持有者）将 USDT/USDC 授权(approve)给本合约
 *   - C 设置 B 为自己的委托操作者
 *   - B 通过本合约调用 delegatedTransfer，转移 C 的 USDT/USDC
 *   - 手续费由 A（手续费支付方）承担，A 预先将手续费代币存入本合约
 *   - 支持多个 C 对应不同的 B
 */
contract DelegatedTransferProxy is Ownable {
    using SafeERC20 for IERC20;

    /// @notice 手续费支付方地址（A）
    address public feePayer;

    /// @notice 手续费比例，基点表示，10000 = 100%
    uint256 public feeRate;

    /// @notice 手续费接收地址（收取手续费的地址）
    address public feeRecipient;

    /// @notice 支持的代币白名单（如 USDT、USDC）
    mapping(address => bool) public supportedTokens;

    /// @notice C => B 的委托关系
    mapping(address => address) public delegatedOperator;

    /// @notice A 在合约中各代币的手续费余额
    mapping(address => mapping(address => uint256)) public feeDeposits;

    event FeePayerUpdated(address indexed oldFeePayer, address indexed newFeePayer);
    event FeeRecipientUpdated(address indexed oldRecipient, address indexed newRecipient);
    event FeeRateUpdated(uint256 oldRate, uint256 newRate);
    event TokenSupported(address indexed token, bool supported);
    event OperatorSet(address indexed holder, address indexed operator);
    event OperatorRemoved(address indexed holder, address indexed operator);
    event FeeDeposited(address indexed depositor, address indexed token, uint256 amount);
    event FeeWithdrawn(address indexed to, address indexed token, uint256 amount);
    event DelegatedTransferExecuted(
        address indexed operator,
        address indexed from,
        address indexed to,
        address token,
        uint256 amount,
        uint256 fee
    );

    constructor(
        address feePayer_,
        address feeRecipient_,
        uint256 feeRate_
    ) Ownable(msg.sender) {
        require(feePayer_ != address(0), "Fee payer cannot be zero address");
        require(feeRecipient_ != address(0), "Fee recipient cannot be zero address");
        require(feeRate_ <= 10000, "Fee rate cannot exceed 100%");

        feePayer = feePayer_;
        feeRecipient = feeRecipient_;
        feeRate = feeRate_;
    }

    // ============ Admin Functions ============

    function setFeePayer(address newFeePayer) external onlyOwner {
        require(newFeePayer != address(0), "Fee payer cannot be zero address");
        address old = feePayer;
        feePayer = newFeePayer;
        emit FeePayerUpdated(old, newFeePayer);
    }

    function setFeeRecipient(address newRecipient) external onlyOwner {
        require(newRecipient != address(0), "Fee recipient cannot be zero address");
        address old = feeRecipient;
        feeRecipient = newRecipient;
        emit FeeRecipientUpdated(old, newRecipient);
    }

    function setFeeRate(uint256 newRate) external onlyOwner {
        require(newRate <= 10000, "Fee rate cannot exceed 100%");
        uint256 old = feeRate;
        feeRate = newRate;
        emit FeeRateUpdated(old, newRate);
    }

    function setSupportedToken(address token, bool supported) external onlyOwner {
        require(token != address(0), "Token cannot be zero address");
        supportedTokens[token] = supported;
        emit TokenSupported(token, supported);
    }

    // ============ Fee Deposit / Withdraw (A操作) ============

    /// @notice A 向合约存入手续费代币
    function depositFee(address token, uint256 amount) external {
        require(supportedTokens[token], "Token not supported");
        require(amount > 0, "Amount must be greater than 0");

        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        feeDeposits[msg.sender][token] += amount;

        emit FeeDeposited(msg.sender, token, amount);
    }

    /// @notice A 提取多余的手续费代币
    function withdrawFee(address token, uint256 amount) external {
        require(feeDeposits[msg.sender][token] >= amount, "Insufficient fee deposit");

        feeDeposits[msg.sender][token] -= amount;
        IERC20(token).safeTransfer(msg.sender, amount);

        emit FeeWithdrawn(msg.sender, token, amount);
    }

    // ============ Operator Management (C操作) ============

    /// @notice C 设置自己的委托操作者 B
    function setOperator(address operator) external {
        require(operator != address(0), "Operator cannot be zero address");
        require(operator != msg.sender, "Cannot set self as operator");

        delegatedOperator[msg.sender] = operator;
        emit OperatorSet(msg.sender, operator);
    }

    /// @notice C 移除自己的委托操作者
    function removeOperator() external {
        address old = delegatedOperator[msg.sender];
        require(old != address(0), "No operator set");

        delete delegatedOperator[msg.sender];
        emit OperatorRemoved(msg.sender, old);
    }

    // ============ Delegated Transfer (B操作) ============

    /// @notice B 代 C 执行转账，手续费从 A 的存款中扣除
    /// @param token 代币地址（USDT/USDC）
    /// @param from C 的地址（代币持有者）
    /// @param to 接收方地址
    /// @param amount 转账金额
    function delegatedTransfer(
        address token,
        address from,
        address to,
        uint256 amount
    ) external {
        require(supportedTokens[token], "Token not supported");
        require(delegatedOperator[from] == msg.sender, "Caller is not the delegated operator");
        require(to != address(0), "Recipient cannot be zero address");
        require(amount > 0, "Amount must be greater than 0");

        uint256 fee = 0;
        if (feeRate > 0) {
            fee = (amount * feeRate) / 10000;
            require(
                feeDeposits[feePayer][token] >= fee,
                "Insufficient fee deposit from fee payer"
            );

            // 从 A 的存款中扣除手续费
            feeDeposits[feePayer][token] -= fee;
            // 手续费转给 feeRecipient
            IERC20(token).safeTransfer(feeRecipient, fee);
        }

        // 从 C 的账户转移代币到接收方（C 需要先 approve 本合约）
        IERC20(token).safeTransferFrom(from, to, amount);

        emit DelegatedTransferExecuted(msg.sender, from, to, token, amount, fee);
    }

    // ============ View Functions ============

    function getOperator(address holder) external view returns (address) {
        return delegatedOperator[holder];
    }

    function calculateFee(uint256 amount) external view returns (uint256) {
        return (amount * feeRate) / 10000;
    }

    function getFeeDeposit(address depositor, address token) external view returns (uint256) {
        return feeDeposits[depositor][token];
    }
}
