// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "./interfaces/IERC20.sol";

interface IKuroi {
    function executor() external view returns (address);
}

interface IOracle {
    function getAssetPrice(address asset) external view returns (uint256);
}

/// @title KuroiSplit
/// @notice Keeps the bot running, then shares everything else between a fixed list of wallets, in fixed proportions.
/// @dev Nobody runs it. There is no owner, and neither the shares nor the costs can ever change. This contract works out
///      the costs by itself, so it does not matter who calls `pay`: the bot does it once a day, and any member can too.
///
///      Costs, in this order:
///      1. Gas. The bot's wallet is filled back up to `gasTarget` MON, from MON, WMON or USDC. Never more than
///         `gasTarget` a day, which is the most that someone with a stolen bot key could draw. Once the owner revokes
///         that key on the trading contract, it gets nothing.
///      2. Hosting. A fixed amount a day to `host`, from USDC. What a poor day cannot cover stays due.
contract KuroiSplit {
    error BadMember();
    error NotMember();
    error NotBot();
    error Busy();
    error MoreGas();
    error NothingOwed();
    error TransferFailed();

    event Paid(address indexed token, address indexed wallet, uint256 amount);
    /// @notice A transfer failed. The money is set aside for that wallet, and the others were paid as usual.
    event SetAside(address indexed token, address indexed wallet, uint256 amount);
    event GasPaid(address indexed token, address indexed bot, uint256 amount);
    event HostingPaid(address indexed host, uint256 amount);
    event WalletChanged(address indexed from, address indexed to);

    struct Member {
        address wallet;
        uint96 parts;
    }

    struct Costs {
        /// @dev The trading contract, which knows the bot's wallet.
        address kuroi;
        /// @dev Whoever pays the hosting bill.
        address host;
        address usdc;
        address wmon;
        /// @dev Aave's price oracle.
        address oracle;
        /// @dev In MON wei. 0 turns gas refills off.
        uint256 gasTarget;
        /// @dev In USDC units. 0 turns it off.
        uint256 hostingPerDay;
    }

    uint256 public constant MAX_MEMBERS = 50;
    /// @dev What a member that is itself a contract may use while it receives MON.
    uint256 internal constant RECEIVE_GAS = 100_000;
    /// @dev Required before each transfer, so a caller cannot make one fail by sending too little gas.
    uint256 internal constant GAS_PER_MEMBER = 250_000;

    uint256 public immutable totalParts;
    address public immutable kuroi;
    address public immutable host;
    address public immutable usdc;
    address public immutable wmon;
    address public immutable oracle;
    uint256 public immutable gasTarget;
    uint256 public immutable hostingPerDay;
    uint256 public immutable start;
    /// @notice USDC paid for hosting so far.
    uint256 public hostingPaid;
    /// @dev How much MON may still go to the bot, as of `_gasAt`. Grows back by `gasTarget` a day.
    uint192 private _gasLeft;
    uint64 private _gasAt;
    Member[] internal _members;
    /// @notice Set aside per token and wallet, waiting for `claim`.
    mapping(address => mapping(address => uint256)) public owed;
    mapping(address => uint256) public totalOwed;
    bool private _busy;

    /// @dev A member could be a contract that calls back in while it is being paid.
    modifier once() {
        if (_busy) revert Busy();
        _busy = true;
        _;
        _busy = false;
    }

    constructor(Member[] memory list, Costs memory c) {
        kuroi = c.kuroi;
        host = c.host;
        usdc = c.usdc;
        wmon = c.wmon;
        oracle = c.oracle;
        gasTarget = c.gasTarget;
        hostingPerDay = c.hostingPerDay;
        start = block.timestamp;
        _gasLeft = uint192(c.gasTarget);
        _gasAt = uint64(block.timestamp);
        if (list.length == 0 || list.length > MAX_MEMBERS) revert BadMember();
        uint256 total;
        for (uint256 i; i < list.length; ++i) {
            if (list[i].parts == 0) revert BadMember();
            _checkNew(list[i].wallet);
            _members.push(list[i]);
            total += list[i].parts;
        }
        totalParts = total;
    }

    receive() external payable {}

    /// @notice Pays the costs from this contract's balance of `token` and shares out the rest. address(0) is native MON.
    function pay(address token) external once {
        _share(token, _payCosts(token, _balance(token) - totalOwed[token], true));
    }

    /// @notice The same without refilling the bot's gas. For the bot itself, when it shuts down for good.
    function payWithoutGas(address token) external once {
        if (msg.sender != IKuroi(kuroi).executor()) revert NotBot();
        _share(token, _payCosts(token, _balance(token) - totalOwed[token], false));
    }

    /// @notice USDC due for hosting now.
    function hostingDue() public view returns (uint256) {
        return hostingPerDay * (block.timestamp - start) / 1 days - hostingPaid;
    }

    /// @notice The most MON that may go to the bot now, however empty its wallet is.
    function gasAllowance() public view returns (uint256) {
        uint256 grown = _gasLeft + gasTarget * (block.timestamp - _gasAt) / 1 days;
        return grown < gasTarget ? grown : gasTarget;
    }

    /// @dev Returns what is left to share.
    function _payCosts(address token, uint256 amount, bool withGas) internal returns (uint256) {
        if (amount == 0) return 0;
        if (withGas && (token == address(0) || token == wmon || token == usdc)) amount -= _payGas(token, amount);
        if (token == usdc) {
            uint256 due = hostingDue();
            if (due > amount) due = amount;
            if (gasleft() < GAS_PER_MEMBER) revert MoreGas();
            if (due > 0 && _send(token, host, due)) {
                hostingPaid += due;
                emit HostingPaid(host, due);
                amount -= due;
            }
        }
        return amount;
    }

    function _payGas(address token, uint256 amount) internal returns (uint256 cut) {
        address bot = IKuroi(kuroi).executor();
        uint256 allowance = gasAllowance();
        if (bot == address(0) || allowance == 0) return 0;
        if (gasleft() < GAS_PER_MEMBER) revert MoreGas();
        // USDC units for 1e30 wei of MON. 0 when the oracle has no answer.
        uint256 rate = _price(wmon) * 1e18;
        uint256 usdcPrice = _price(usdc);
        rate = usdcPrice == 0 ? 0 : rate / usdcPrice;
        // The bot turns WMON and USDC into MON itself. Until it has, they count as MON it already holds.
        uint256 has = bot.balance + IERC20(wmon).balanceOf(bot);
        if (rate > 0) has += IERC20(usdc).balanceOf(bot) * 1e30 / rate;
        if (has >= gasTarget) return 0;
        uint256 need = gasTarget - has;
        if (need > allowance) need = allowance;

        cut = token == usdc ? need * rate / 1e30 : need;
        if (cut > amount) cut = amount;
        if (gasleft() < GAS_PER_MEMBER) revert MoreGas();
        if (cut == 0 || !_send(token, bot, cut)) return 0;
        uint256 used = token == usdc ? cut * 1e30 / rate : cut;
        _gasLeft = uint192(used < allowance ? allowance - used : 0);
        _gasAt = uint64(block.timestamp);
        emit GasPaid(token, bot, cut);
    }

    function _price(address token) internal view returns (uint256) {
        (bool ok, bytes memory ret) = oracle.staticcall(abi.encodeCall(IOracle.getAssetPrice, (token)));
        return ok && ret.length == 32 ? uint256(bytes32(ret)) : 0;
    }

    /// @dev What rounding leaves behind, less than one unit per member, is part of the next payment.
    function _share(address token, uint256 amount) internal {
        uint256 n = _members.length;
        for (uint256 i; i < n; ++i) {
            Member memory m = _members[i];
            uint256 share = amount * m.parts / totalParts;
            if (share == 0) continue;
            if (gasleft() < GAS_PER_MEMBER) revert MoreGas();
            if (_send(token, m.wallet, share)) {
                emit Paid(token, m.wallet, share);
            } else {
                owed[token][m.wallet] += share;
                totalOwed[token] += share;
                emit SetAside(token, m.wallet, share);
            }
        }
    }

    /// @notice Collect what was set aside for you, to a wallet that can receive it.
    function claim(address token, address to) external once {
        uint256 amount = owed[token][msg.sender];
        if (amount == 0) revert NothingOwed();
        owed[token][msg.sender] = 0;
        totalOwed[token] -= amount;
        if (to == address(0) || !_send(token, to, amount)) revert TransferFailed();
        emit Paid(token, to, amount);
    }

    /// @notice Move your own share to another wallet. Only the wallet that has the share can do this.
    function changeWallet(address to) external once {
        uint256 n = _members.length;
        for (uint256 i; i < n; ++i) {
            if (_members[i].wallet != msg.sender) continue;
            _checkNew(to);
            _members[i].wallet = to;
            emit WalletChanged(msg.sender, to);
            return;
        }
        revert NotMember();
    }

    function members() external view returns (Member[] memory) {
        return _members;
    }

    function _checkNew(address wallet) internal view {
        if (wallet == address(0) || wallet == address(this)) revert BadMember();
        for (uint256 i; i < _members.length; ++i) {
            if (_members[i].wallet == wallet) revert BadMember();
        }
    }

    function _balance(address token) internal view returns (uint256) {
        return token == address(0) ? address(this).balance : IERC20(token).balanceOf(address(this));
    }

    /// @dev Accepts tokens that return nothing as well as tokens that return a bool. Never reverts for the member's sake.
    function _send(address token, address to, uint256 amount) internal returns (bool ok) {
        if (token == address(0)) {
            // No return data is copied, so a member cannot make this expensive.
            assembly ("memory-safe") {
                ok := call(RECEIVE_GAS, to, amount, 0, 0, 0, 0)
            }
        } else {
            bytes memory ret;
            (ok, ret) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
            ok = ok && (ret.length == 0 || (ret.length >= 32 && uint256(bytes32(ret)) == 1));
        }
    }
}
