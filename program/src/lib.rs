// SOLamat vault program — native Rust, no Anchor.
//
// Parametric rug cover on Solana:
//   - A keeper initializes a config account and a SOL vault (PDA).
//   - A buyer buys a policy: pays a premium (cover / 10) into the vault and
//     gets a policy account (PDA) recording pool, cover, window and the
//     compound trigger thresholds.
//   - The monitoring agent (keeper) evaluates the CoinGecko compound
//     trigger off-chain; when it fires, the keeper calls PayClaim and the
//     program pays the cover from the vault to the buyer.
//   - After the window passes, anyone can expire an untouched policy.
//
// Instruction tags (first byte of instruction data):
//   0 = Initialize   data: none (keeper = payer)
//   1 = BuyPolicy    data: cover_lamports u64 LE, window_secs i64 LE,
//                          reserve_drop_pct u8, price_drop_pct u8
//   2 = PayClaim     data: none (keeper only)
//   3 = ExpirePolicy data: none (permissionless, after window)

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction,
    sysvar::Sysvar,
};

entrypoint!(process_instruction);

const CONFIG_SEED: &[u8] = b"config";
const VAULT_SEED: &[u8] = b"solamat-vault";
const POLICY_SEED: &[u8] = b"policy";

const CONFIG_LEN: usize = 64; // keeper 32 + bump 1 + padding
const POLICY_LEN: usize = 128;
// Policy layout offsets
const P_STATUS: usize = 0; // u8: 0 active, 1 claimed, 2 expired
const P_BUYER: usize = 1; // 32 bytes
const P_POOL: usize = 33; // 32 bytes
const P_PREMIUM: usize = 65; // u64 LE
const P_COVER: usize = 73; // u64 LE
const P_START: usize = 81; // i64 LE (unix seconds, from Clock)
const P_WINDOW: usize = 89; // i64 LE (seconds)
const P_RESERVE_DROP: usize = 97; // u8
const P_PRICE_DROP: usize = 98; // u8
const P_BUMP: usize = 99; // u8

fn read_u64(data: &[u8], off: usize) -> Result<u64, ProgramError> {
    data.get(off..off + 8)
        .map(|s| u64::from_le_bytes(s.try_into().unwrap()))
        .ok_or(ProgramError::InvalidInstructionData)
}
fn read_i64(data: &[u8], off: usize) -> Result<i64, ProgramError> {
    Ok(read_u64(data, off)? as i64)
}

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    let tag = instruction_data
        .first()
        .ok_or(ProgramError::InvalidInstructionData)?;
    match tag {
        0 => initialize(program_id, accounts),
        1 => buy_policy(program_id, accounts, instruction_data),
        2 => pay_claim(program_id, accounts),
        3 => expire_policy(program_id, accounts),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn initialize(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let payer = next_account_info(it)?;
    let config = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let system_program = next_account_info(it)?;

    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (config_pda, config_bump) = Pubkey::find_program_address(&[CONFIG_SEED], program_id);
    let (vault_pda, vault_bump) = Pubkey::find_program_address(&[VAULT_SEED], program_id);
    if config.key != &config_pda || vault.key != &vault_pda {
        return Err(ProgramError::InvalidSeeds);
    }
    if !config.data_is_empty() || !vault.data_is_empty() {
        return Err(ProgramError::AccountAlreadyInitialized);
    }

    let rent = Rent::get()?;
    let config_seeds: &[&[u8]] = &[CONFIG_SEED, &[config_bump]];
    invoke_signed(
        &system_instruction::create_account(
            payer.key,
            config.key,
            rent.minimum_balance(CONFIG_LEN),
            CONFIG_LEN as u64,
            program_id,
        ),
        &[payer.clone(), config.clone(), system_program.clone()],
        &[config_seeds],
    )?;
    let vault_seeds: &[&[u8]] = &[VAULT_SEED, &[vault_bump]];
    invoke_signed(
        &system_instruction::create_account(
            payer.key,
            vault.key,
            rent.minimum_balance(0),
            0,
            program_id,
        ),
        &[payer.clone(), vault.clone(), system_program.clone()],
        &[vault_seeds],
    )?;


    let mut data = config.try_borrow_mut_data()?;
    data[0..32].copy_from_slice(payer.key.as_ref()); // keeper = initializer
    data[32] = config_bump;
    msg!("SOLamat initialized. keeper={} vault={}", payer.key, vault_pda);
    Ok(())
}

fn buy_policy(program_id: &Pubkey, accounts: &[AccountInfo], ix: &[u8]) -> ProgramResult {
    let cover = read_u64(ix, 1)?;
    let window_secs = read_i64(ix, 9)?;
    let reserve_drop = *ix.get(17).ok_or(ProgramError::InvalidInstructionData)?;
    let price_drop = *ix.get(18).ok_or(ProgramError::InvalidInstructionData)?;
    if cover == 0 || window_secs <= 0 || reserve_drop == 0 || reserve_drop > 100 || price_drop == 0 || price_drop > 100 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let premium = cover / 10;

    let it = &mut accounts.iter();
    let buyer = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let policy = next_account_info(it)?;
    let pool_info = next_account_info(it)?; // pool address is passed as a read-only account key
    let system_program = next_account_info(it)?;

    if !buyer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (vault_pda, _) = Pubkey::find_program_address(&[VAULT_SEED], program_id);
    if vault.key != &vault_pda {
        return Err(ProgramError::InvalidSeeds);
    }
    let (policy_pda, policy_bump) = Pubkey::find_program_address(
        &[POLICY_SEED, buyer.key.as_ref(), pool_info.key.as_ref()],
        program_id,
    );
    if policy.key != &policy_pda {
        return Err(ProgramError::InvalidSeeds);
    }
    if !policy.data_is_empty() {
        return Err(ProgramError::AccountAlreadyInitialized);
    }

    // Premium: buyer -> vault (system transfer).
    invoke(
        &system_instruction::transfer(buyer.key, vault.key, premium),
        &[buyer.clone(), vault.clone(), system_program.clone()],
    )?;

    // Policy account: buyer pays rent, program owns it.
    let rent = Rent::get()?;
    let lamports = rent.minimum_balance(POLICY_LEN);
    invoke_signed(
        &system_instruction::create_account(buyer.key, policy.key, lamports, POLICY_LEN as u64, program_id),
        &[buyer.clone(), policy.clone(), system_program.clone()],
        &[&[POLICY_SEED, buyer.key.as_ref(), pool_info.key.as_ref(), &[policy_bump]]],
    )?;

    let now = Clock::get()?.unix_timestamp;
    let mut data = policy.try_borrow_mut_data()?;
    data[P_STATUS] = 0;
    data[P_BUYER..P_BUYER + 32].copy_from_slice(buyer.key.as_ref());
    data[P_POOL..P_POOL + 32].copy_from_slice(pool_info.key.as_ref());
    data[P_PREMIUM..P_PREMIUM + 8].copy_from_slice(&premium.to_le_bytes());
    data[P_COVER..P_COVER + 8].copy_from_slice(&cover.to_le_bytes());
    data[P_START..P_START + 8].copy_from_slice(&now.to_le_bytes());
    data[P_WINDOW..P_WINDOW + 8].copy_from_slice(&window_secs.to_le_bytes());
    data[P_RESERVE_DROP] = reserve_drop;
    data[P_PRICE_DROP] = price_drop;
    data[P_BUMP] = policy_bump;
    msg!(
        "SOLamat policy bought. buyer={} pool={} premium={} cover={}",
        buyer.key, pool_info.key, premium, cover
    );
    Ok(())
}

fn pay_claim(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let keeper = next_account_info(it)?;
    let config = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let policy = next_account_info(it)?;
    let buyer = next_account_info(it)?;

    if !keeper.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (config_pda, _) = Pubkey::find_program_address(&[CONFIG_SEED], program_id);
    let (vault_pda, _) = Pubkey::find_program_address(&[VAULT_SEED], program_id);
    if config.key != &config_pda || vault.key != &vault_pda {
        return Err(ProgramError::InvalidSeeds);
    }
    {
        let cdata = config.try_borrow_data()?;
        if cdata[0..32] != *keeper.key.as_ref() {
            msg!("SOLamat claim rejected: signer is not the keeper");
            return Err(ProgramError::InvalidAccountData);
        }
    }
    if policy.owner != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }

    let cover: u64;
    {
        let mut pdata = policy.try_borrow_mut_data()?;
        if pdata[P_STATUS] != 0 {
            return Err(ProgramError::InvalidAccountData); // not active
        }
        if pdata[P_BUYER..P_BUYER + 32] != *buyer.key.as_ref() {
            return Err(ProgramError::InvalidAccountData);
        }
        cover = u64::from_le_bytes(pdata[P_COVER..P_COVER + 8].try_into().unwrap());
        pdata[P_STATUS] = 1; // claimed
    }

    if **vault.try_borrow_lamports()? < cover {
        msg!("SOLamat claim failed: vault underfunded");
        return Err(ProgramError::InsufficientFunds);
    }
    **vault.try_borrow_mut_lamports()? -= cover;
    **buyer.try_borrow_mut_lamports()? += cover;
    msg!("SOLamat claim PAID. buyer={} cover={}", buyer.key, cover);
    Ok(())
}

fn expire_policy(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let policy = next_account_info(it)?;
    if policy.owner != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }
    let now = Clock::get()?.unix_timestamp;
    let mut pdata = policy.try_borrow_mut_data()?;
    if pdata[P_STATUS] != 0 {
        return Err(ProgramError::InvalidAccountData);
    }
    let start = i64::from_le_bytes(pdata[P_START..P_START + 8].try_into().unwrap());
    let window = i64::from_le_bytes(pdata[P_WINDOW..P_WINDOW + 8].try_into().unwrap());
    if now <= start + window {
        return Err(ProgramError::InvalidAccountData); // still inside window
    }
    pdata[P_STATUS] = 2; // expired
    msg!("SOLamat policy expired.");
    Ok(())
}
