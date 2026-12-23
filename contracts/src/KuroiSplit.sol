// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "./interfaces/IERC20.sol";

/// @title KuroiSplit
/// @notice Shares everything it receives between a fixed list of wallets, in fixed proportions.
/// @dev Nobody runs it. There is no owner, the shares can never change, and money can only go to the members. So it
///      does not matter who calls `pay`: the bot does it once a day, and any member can too.
contract KuroiSplit {
    error BadMember();
    error NotMember();
    error Busy();
    error MoreGas();
    error NothingOwed();
    error TransferFailed();

    event Paid(address indexed token, address indexed wallet, uint256 amount);
    /// @notice A transfer failed. The money is set aside for that wallet, and the others were paid as usual.
    event SetAside(address indexed token, address indexed wallet, uint256 amount);
    event WalletChanged(address indexed from, address indexed to);

    struct Member {
        address wallet;
        uint96 parts;
    }

    uint256 public constant MAX_MEMBERS = 50;
    /// @dev What a member that is itself a contract may use while it receives MON.
    uint256 internal constant RECEIVE_GAS = 100_000;
    /// @dev Required before each transfer, so a caller cannot make one fail by sending too little gas.
    uint256 internal constant GAS_PER_MEMBER = 250_000;

    uint256 public immutable totalParts;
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

    constructor(Member[] memory list) {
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

    /// @notice Shares out this contract's whole balance of `token`. address(0) is native MON.
    /// @dev What rounding leaves behind, less than one unit per member, is part of the next payment.
    function pay(address token) external once {
        uint256 amount = _balance(token) - totalOwed[token];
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
