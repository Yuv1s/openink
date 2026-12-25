#!/bin/sh
# Makes the .p12 files that import.test.ts reads. They are test keys, for nothing else. Needs OpenSSL 3.
# Run from this folder: sh make.sh. Each opens with the password "påss word 1".
set -e
export MSYS_NO_PATHCONV=1
P=file:tmp/password
T=tmp; mkdir tmp; printf '%s' 'påss word 1' > tmp/password
AES="-keypbe AES-256-CBC -certpbe AES-256-CBC -macalg sha256"
key() { openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:$2 -out "$T/$1.key" 2>/dev/null; }
eckey() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:$2 -out "$T/$1.key"; }
# name, subject, issuer's name, digest, extensions, more
cert() {
  n=$1; s=$2; i=$3; d=$4; printf '%b' "$5" > "$T/ext"; shift 5
  printf '[req]\nprompt=no\nutf8=yes\nstring_mask=utf8only\ndistinguished_name=who\n[who]\n%s\n' "$s" > "$T/conf" # in a file, as Windows would garble the é
  openssl req -new -config "$T/conf" -key "$T/$n.key" -out "$T/$n.csr"
  if [ "$n" = "$i" ]; then by="-signkey $T/$n.key"; else by="-CA $T/$i.crt -CAkey $T/$i.key"; fi
  openssl x509 -req -in "$T/$n.csr" $by -$d -extfile "$T/ext" -out "$T/$n.crt" -set_serial 0x$(openssl rand -hex 8) "$@" 2>/dev/null
}
LONG="-not_before 20200101000000Z -not_after 20991231235959Z"
CA='basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n'
SIGNER='keyUsage=critical,digitalSignature,nonRepudiation\nsubjectAltName=email:jane@example.com\n'
WHO='O=Example Ltd
CN=Jané Doe'

key root 2048; cert root 'CN=Example Root' root sha1 "$CA" $LONG
key middle 2048; cert middle 'CN=Example Middle' root sha256 "$CA" $LONG
key other 2048; cert other 'CN=Not Part Of It' other sha256 "$CA" $LONG
key rsa 2048; cert rsa "$WHO" middle sha256 "$SIGNER" $LONG
cat "$T/root.crt" "$T/other.crt" "$T/middle.crt" > "$T/rest.pem" # out of order, with one too many
p12() { o=$1; k=$2; c=$3; shift 3; openssl pkcs12 -export -inkey "$T/$k.key" -in "$T/$c.crt" -out "$o.p12" -passout "$P" "$@"; }
p12 chain rsa rsa -certfile "$T/rest.pem" $AES
p12 old-encryption rsa rsa -legacy -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1
p12 old-certificates rsa rsa -legacy -keypbe AES-256-CBC -certpbe PBE-SHA1-RC2-40 -macalg sha256
p12 no-mac rsa rsa -nomac -keypbe AES-256-CBC -certpbe AES-256-CBC
openssl pkcs12 -export -nokeys -in "$T/rsa.crt" -out no-key.p12 -passout "$P" $AES
openssl pkcs12 -export -nocerts -inkey "$T/rsa.key" -out no-match.p12 -passout "$P" $AES
for c in 256 384 521; do eckey p$c P-$c; cert p$c "$WHO" p$c sha256 "$SIGNER" $LONG; p12 p$c p$c p$c $AES; done
eckey k1 secp256k1; cert k1 "$WHO" k1 sha256 "$SIGNER" $LONG; p12 unsupported-key k1 k1 $AES
key small 1024; cert small "$WHO" small sha256 "$SIGNER" $LONG; p12 weak-key small small $AES
key sha1 2048; cert sha1 "$WHO" middle sha1 "$SIGNER" $LONG; p12 weak-signature sha1 sha1 $AES
key tls 2048; cert tls "$WHO" middle sha256 'keyUsage=critical,keyEncipherment\n' $LONG; p12 not-for-signing tls tls $AES
key past 2048; cert past "$WHO" middle sha256 "$SIGNER" -not_before 20200101000000Z -not_after 20210101000000Z; p12 expired past past $AES
key later 2048; cert later "$WHO" middle sha256 "$SIGNER" -not_before 20980101000000Z -not_after 20991231235959Z; p12 not-yet later later $AES
key pss 2048; cert pss "$WHO" middle sha1 "$SIGNER" $LONG -sigopt rsa_padding_mode:pss; p12 weak-pss pss pss $AES
openssl genpkey -genparam -algorithm DSA -pkeyopt dsa_paramgen_bits:2048 -out "$T/dsa.params" 2>/dev/null
openssl genpkey -paramfile "$T/dsa.params" -out "$T/dsa.key"; cert dsa 'CN=Example DSA' dsa sha256 "$CA" $LONG
key bydsa 2048; cert bydsa "$WHO" dsa sha1 "$SIGNER" $LONG; p12 weak-dsa bydsa bydsa $AES
# The same issuer three times: now, one that has ended, and one that hasn't begun but lasts longer.
cp "$T/middle.key" "$T/older.key"; cert older 'CN=Example Middle' root sha256 "$CA" -not_before 20200101000000Z -not_after 20210101000000Z
cp "$T/middle.key" "$T/newer.key"; cert newer 'CN=Example Middle' root sha256 "$CA" -not_before 20980101000000Z -not_after 21001231235959Z
cat "$T/newer.crt" "$T/middle.crt" "$T/older.crt" > "$T/each.pem"; p12 renewed-issuer rsa rsa -certfile "$T/each.pem" $AES
# One key's certificate three times: now, one that hasn't begun, and one that can't sign. The last two last longer.
key renewed 2048; cert renewed "$WHO" renewed sha256 "$SIGNER" $LONG
cp "$T/renewed.key" "$T/soon.key"; cert soon "$WHO" soon sha256 "$SIGNER" -not_before 20980101000000Z -not_after 21001231235959Z
cp "$T/renewed.key" "$T/cipher.key"; cert cipher "$WHO" cipher sha256 'keyUsage=critical,keyEncipherment\n' -not_before 20200101000000Z -not_after 21011231235959Z
cat "$T/soon.crt" "$T/cipher.crt" > "$T/both.pem"; p12 renewed renewed renewed -certfile "$T/both.pem" $AES
# Three issuers of 20 kB each.
BIG="$CA"'1.2.3.4=ASN1:UTF8String:'$(head -c 20000 /dev/zero | tr '\0' x)'\n'
key big3 2048; cert big3 'CN=Big 3' big3 sha256 "$BIG" $LONG
key big2 2048; cert big2 'CN=Big 2' big3 sha256 "$BIG" $LONG
key big1 2048; cert big1 'CN=Big 1' big2 sha256 "$BIG" $LONG
key under 2048; cert under "$WHO" big1 sha256 "$SIGNER" $LONG
cat "$T/big1.crt" "$T/big2.crt" "$T/big3.crt" > "$T/big.pem"; p12 long-chain under under -certfile "$T/big.pem" $AES
key alone 2048; cert alone "$WHO" alone sha256 "$SIGNER"'1.2.3.4=ASN1:UTF8String:'$(head -c 50000 /dev/zero | tr '\0' x)'\n' $LONG; p12 long-alone alone alone $AES
for i in $(seq 100); do cat "$T/root.crt"; done > "$T/many.pem"; p12 many-certificates rsa rsa -certfile "$T/many.pem" $AES
p12 many-rounds rsa rsa $AES -iter 150000
p12 many-rounds-together rsa rsa $AES -iter 6000000 -nomaciter
rm -r "$T"
