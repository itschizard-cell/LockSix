pub fn validate(password: &str, username: &str) -> Result<(), String> {
    // Bound estimator work before allocating its pattern-matching structures.
    if password.len() > 256 || password.chars().count() < 15 {
        return Err(
            "Use a master password of at least 15 characters and at most 256 UTF-8 bytes.".into(),
        );
    }
    let username = username.trim().to_lowercase();
    let estimate = zxcvbn::zxcvbn(password, &[&username, "securevault", "locksix"]);
    if estimate.score() < zxcvbn::Score::Four || estimate.guesses_log10() < 14.0 {
        return Err("This master password is too predictable. Use a unique, long password or several randomly chosen unrelated words. Avoid names, dates, repetitions and common phrases.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_long_but_predictable_passwords() {
        for value in [
            "aaaaaaaaaaaaaaaaaaaa",
            "Password123456789!",
            "12345678901234567890",
            "qwertyuiopasdfghjkl",
            "securevaultsecurevault",
            "locksixlocksixlocksix",
            "ownerownerownerowner",
        ] {
            assert!(validate(value, "owner").is_err());
        }
        assert!(validate(&"a".repeat(257), "owner").is_err());
    }
    #[test]
    fn accepts_strong_disposable_fixtures() {
        assert!(validate("9hK!4sZ@8wQ#2rN%7vT&6bF", "owner").is_ok());
        assert!(validate("marigold glacier oboe tungsten zeppelin apricot", "owner").is_ok());
    }
}
