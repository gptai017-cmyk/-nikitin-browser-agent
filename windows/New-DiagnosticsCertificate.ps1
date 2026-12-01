param(
    [Parameter(Mandatory)][string]$Address,
    [Parameter(Mandatory)][string]$Directory
)
$directory = (Resolve-Path -LiteralPath $Directory).Path
if ((Test-Path (Join-Path $directory 'tls-cert.pem')) -or (Test-Path (Join-Path $directory 'tls-key.pem'))) {
    throw 'TLS files already exist'
}
$ErrorActionPreference = 'Stop'
$rsa = [Security.Cryptography.RSA]::Create(2048)
try {
    $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
        'CN=Nikitin diagnostics', $rsa, [Security.Cryptography.HashAlgorithmName]::SHA256,
        [Security.Cryptography.RSASignaturePadding]::Pkcs1
    )
    $names = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    $names.AddIpAddress([Net.IPAddress]::Parse($Address))
    $request.CertificateExtensions.Add($names.Build())
    $cert = $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5), [DateTimeOffset]::UtcNow.AddDays(1))
    [IO.File]::WriteAllText((Join-Path $directory 'tls-cert.pem'), $cert.ExportCertificatePem())
    [IO.File]::WriteAllText((Join-Path $directory 'tls-key.pem'), $rsa.ExportPkcs8PrivateKeyPem())
} finally {
    $rsa.Dispose()
}
