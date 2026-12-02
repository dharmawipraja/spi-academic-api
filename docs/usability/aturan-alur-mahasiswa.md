# Aturan alur mahasiswa: untuk diperiksa Staf Akademik

Setiap baris adalah satu keadaan mahasiswa, satu tindakan, dan hasil yang seharusnya terjadi di aplikasi. Semua baris sudah diuji otomatis dan aplikasi berperilaku persis seperti tertulis. Yang perlu diperiksa: apakah hasil itu memang benar menurut cara kerja SPI.

Cara memeriksa: isi kolom "Setuju?" dengan Ya atau Tidak. Bila Tidak, tulis yang benar di Catatan. Baris bertanda ⚠ belum punya dasar keputusan tertulis, jadi mohon perhatian khusus.


## Status perkuliahan

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 1 | In house | Ubah status ke Magang | Staf Akademik | Ditolak: Magang dimulai dengan Mulai magang | | |
| 2 | Magang | Ubah status ke In house | Staf Akademik | Ditolak: mahasiswa yang kembali dari tempat magang dicatat dengan Kembali dari tempat magang | | |
| 3 | Magang | Ubah status ke Cuti dengan alasan | Staf Akademik | Menjadi Cuti; magangnya berakhir (Berhenti) pada tanggal itu | | |
| 4 | Magang | Ubah status massal ke In house | Staf Akademik | Dilewati dan disebut di hasil: Magang kembali ke In house lewat Kembali dari tempat magang | | |
| 5 | In house | Ubah status ke Cuti tanpa alasan | Staf Akademik | Ditolak: Cuti perlu alasan | | |
| 6 | In house | Ubah status ke Cuti dengan alasan | Staf Akademik | Menjadi Cuti, alasannya disimpan | | |
| 7 | In house | Ubah status ke Cuti dengan alasan, Sejak besok | Staf Akademik | Ditolak: Sejak tidak boleh melewati hari ini; status dicatat pada harinya | | |
| 8 | In house | Ubah status ke Keluar tanpa alasan | Staf Akademik | Ditolak: Keluar perlu alasan | | |
| 9 | Magang | Ubah status ke Keluar dengan alasan | Staf Akademik | Menjadi Keluar (tidak bisa masuk aplikasi lagi); magangnya berakhir (Berhenti) | | |
| 10 | Cuti | Ubah status ke In house | Staf Akademik | Kembali In house, alasan cuti dihapus | | |
| 11 | Keluar | Ubah status ke In house (salah input) | Staf Akademik | Kembali In house | | |
| 12 | Lulus | Ubah status ke In house lewat formulir | Staf Akademik | Ditolak: status Lulus tidak bisa diubah tangan; jalan kembalinya Urungkan unggah laporan atau Urungkan lulus | | |
| 13 | Lulus | Ubah status massal ke Cuti | Staf Akademik | Dilewati dan disebut di hasil; mahasiswa lain tetap diubah | | |
| 14 | Magang, sudah pindah tempat | Ubah status massal ke Cuti, tanggal sebelum tempat sekarang dimulai | Staf Akademik | Dilewati dan disebut di hasil dengan tanggal mulai tempatnya; mahasiswa lain tetap diubah | | |
| 15 | Menunggu laporan (sudah kembali dari tempat magang hari ini) | Ubah status massal ke Cuti, tanggal sebelum status sekarang dimulai | Staf Akademik | Dilewati dan disebut di hasil dengan tanggal status sekarang; mahasiswa lain tetap diubah | | |
| 16 | Keluar, sudah punya data program lain yang In house | Ubah status massal ke Cuti | Staf Akademik | Dilewati dan disebut di hasil: satu mahasiswa hanya punya satu program yang berjalan; mahasiswa lain tetap diubah | | |
| 17 | Magang | Ubah Sejak saja di formulir status | Staf Akademik | Ditolak: tanggal Magang dicatat lewat Mulai magang, jadi diubah lewat Perbaiki di bagian Magang | | |
| 18 | Cuti | Perbaiki tanggal status | Staf Akademik | Tanggal Cuti dipindah, di antara status sebelum dan sesudahnya | | |
| 19 | Magang | Perbaiki tanggal status | Staf Akademik | Ditolak: tanggal Magang dicatat lewat Mulai magang, jadi diubah lewat Perbaiki di bagian Magang | | |
| 20 | Lulus | Perbaiki tanggal status | Staf Akademik | Ditolak: tanggal Lulus tidak diperbaiki | | |
| 21 | Naik program | Ubah status ke In house lewat formulir | Staf Akademik | Ditolak: status Naik program tidak diubah tangan | | |
| 22 | Naik program | Ubah status massal ke Keluar | Staf Akademik | Dilewati dan disebut di hasil; mahasiswa lain tetap diubah | | |

## Magang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 23 | In house | Mulai magang dengan tempat magang dan dosen pembimbing | Staf Akademik | Menjadi Magang sejak hari Mulai, dengan magang yang berjalan di tempat magang dan dengan dosen pembimbing itu | | |
| 24 | Cuti | Mulai magang | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa In house yang mulai magang | | |
| 25 | Naik program | Mulai magang | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa In house yang mulai magang | | |
| 26 | Magang | Kembali dari tempat magang | Staf Akademik | Menjadi In house pada hari itu; magangnya berakhir Kembali dan menunggu laporan; kelasnya tidak berubah | | |
| 27 | In house | Kembali dari tempat magang | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa yang sedang magang | | |
| 28 | Menunggu laporan (sudah kembali dari tempat magang) | Kembali dari tempat magang | Staf Akademik | Dilewati dan disebut di hasil: sudah kembali | | |
| 29 | Menunggu laporan (sudah kembali dari tempat magang) | Mulai magang di tempat lain | Staf Akademik | Dilewati dan disebut di hasil: sudah kembali dan menunggu laporan akhir; bila ia pindah tempat, bukan kembali, pakai Urungkan kembali lalu Pindah tempat | | |
| 30 | Laporan diterima, belum ada nilai | Mulai magang | Staf Akademik | Dilewati dan disebut di hasil: laporannya sudah diterima; isi nilainya, lalu luluskan | | |
| 31 | In house sejak hari ini (kembali dari Cuti), belum pernah magang | Mulai magang bertanggal sebelum hari itu | Staf Akademik | Dilewati dan disebut di hasil dengan tanggal status sekarang; mahasiswa lain tetap mulai | | |
| 32 | Magang | Pindah tempat ke Hotel B | Staf Akademik | Tetap Magang dan magang yang sama; tempat baru dari hari itu | | |
| 33 | Magang | Pindah tempat bertanggal sebelum Mulai | Staf Akademik | Dilewati dan disebut di hasil: tanggal pindah harus setelah awal tempat sekarang | | |
| 34 | Magang sudah pindah ke Hotel B | Pindah tempat ke Hotel B | Staf Akademik | Dilewati dan disebut di hasil: sudah di tempat itu | | |
| 35 | Magang sudah pindah ke Hotel B | Kembali dari tempat magang bertanggal sebelum pindah | Staf Akademik | Dilewati dan disebut di hasil: magang tidak bisa berakhir sebelum tempat sekarang dimulai | | |
| 36 | Magang sudah pindah ke Hotel B | Kembali dari tempat magang | Staf Akademik | Menjadi In house; magangnya berakhir Kembali di tempat terakhir dengan kedua tempat tercatat | | |
| 37 | Magang | Ganti dosen pembimbing | Staf Akademik | Magang yang berjalan memakai dosen pembimbing baru; tempat dan status tetap | | |
| 38 | In house | Ganti dosen pembimbing | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa yang sedang magang | | |
| 39 | Magang | Ganti dosen pembimbing ke dosen pembimbingnya sendiri | Staf Akademik | Tidak berubah, tidak dihitung dan tidak dilewati: tidak ada yang perlu diubah | | |
| 40 | Magang, dibimbing dosen ini | Pindah tempat | Dosen pembimbingnya | Tetap Magang; tempat magang berganti dari hari itu | | |
| 41 | Magang, dibimbing dosen lain | Pindah tempat | Dosen lain | Tidak berubah dan tidak menyebut mahasiswanya: dosen hanya bisa memindahkan mahasiswa bimbingannya | | |
| 42 | Menunggu laporan, dosen pembimbing terakhirnya dosen ini | Pindah tempat | Dosen pembimbingnya | Tidak berubah: dosen hanya memindahkan mahasiswa yang sedang magang | | |
| 43 | Magang | Urungkan mulai magang | Staf Akademik | Magangnya dihapus; kembali In house dengan tanggal sejak sebelum Mulai | | |
| 44 | Magang dari impor, sudah pindah tempat | Urungkan mulai magang | Staf Akademik | Dilewati dan disebut di hasil: langkah terakhirnya pindah tempat, bukan mulai magang | | |
| 45 | Magang dari impor | Urungkan mulai magang | Staf Akademik | Dilewati dan disebut di hasil: magang dari impor tidak dihapus; diperbaiki lewat Perbaiki | | |
| 46 | Magang sudah pindah ke Hotel B | Urungkan pindah | Staf Akademik | Tempat terbarunya dihapus; tetap Magang di tempat sebelumnya | | |
| 47 | Menunggu laporan (sudah kembali dari tempat magang) | Urungkan kembali | Staf Akademik | Magangnya dibuka lagi; kembali berstatus Magang sejak Mulai magang | | |
| 48 | Cuti, dan Cuti itu menghentikan magangnya | Urungkan berhenti | Staf Akademik | Magangnya dibuka lagi; kembali berstatus Magang sejak Mulai magang, alasan cuti dihapus | | |
| 49 | Menunggu laporan, lalu dosen pembimbingnya dinonaktifkan | Urungkan kembali tanpa dosen pembimbing pengganti | Staf Akademik | Dilewati dan disebut di hasil dengan nama dosennya: magangnya tidak dibuka lagi di bawah dosen yang tidak aktif | | |
| 50 | Menunggu laporan, lalu dosen pembimbingnya dinonaktifkan | Urungkan kembali dengan dosen pembimbing pengganti | Staf Akademik | Magangnya dibuka lagi di bawah dosen pengganti; kembali berstatus Magang sejak Mulai magang | | |
| 51 | Keluar setelah Magang, dan mahasiswa itu sudah mulai D2 In house | Urungkan berhenti | Staf Akademik | Dilewati dan disebut di hasil: program lain mahasiswa itu sedang berjalan, jadi tidak kembali berstatus Magang | | |
| 52 | Menunggu laporan (sudah kembali dari tempat magang) | Urungkan mulai magang (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: langkah magang terakhirnya sudah bukan Mulai | | |
| 53 | Lulus | Urungkan kembali | Staf Akademik | Dilewati dan disebut di hasil: magang mahasiswa Lulus tidak diurungkan; jalan kembalinya Urungkan unggah laporan | | |
| 54 | Lulus setelah kembali dari tempat magang (In house) | Urungkan kembali (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: laporannya sudah diunggah; jalan kembalinya Urungkan unggah laporan | | |
| 55 | Laporan diterima, belum ada nilai | Urungkan kembali (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: langkah terakhirnya unggah laporan; jalan kembalinya Urungkan unggah laporan | | |
| 56 | Kembali dari tempat magang, lalu Lanjut program | Urungkan kembali (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: program berikutnya sudah dimulai | | |
| 57 | Magang | Perbaiki tempat magang | Staf Akademik | Tempat magang diganti di catatan yang sama, tanpa baris riwayat baru; status tetap | | |
| 58 | Lulus | Perbaiki tempat magang | Staf Akademik | Ditolak: magang mahasiswa yang sudah Lulus tidak diubah lagi | | |
| 59 | Magang sudah pindah ke Hotel B | Perbaiki tempat pertama menjadi Hotel B | Staf Akademik | Ditolak: dua tempat yang berurutan tidak boleh sama | | |
| 60 | Menunggu laporan (sudah kembali dari tempat magang) | Perbaiki dosen pembimbing ke dosen yang sudah tidak aktif | Staf Akademik | Dosen pembimbing diganti di catatan yang sama: magang yang sudah berakhir boleh mencatat dosen yang kini tidak aktif | | |
| 61 | Magang | Perbaiki dosen pembimbing | Staf Akademik | Ditolak: dosen pembimbing magang yang berjalan diganti lewat Ganti dosen pembimbing | | |
| 62 | Cuti, dan Cuti itu menghentikan magangnya | Perbaiki tanggal berhenti di magangnya | Staf Akademik | Ditolak: tanggal berhenti milik status Cuti; ubah lewat Perbaiki pada status Cuti di riwayat status | | |
| 63 | Menunggu laporan (sudah kembali dari tempat magang) | Perbaiki tanggal kembali ke hari lain | Staf Akademik | Tanggal kembali berubah di magangnya, dan status In house yang dimulainya ikut berpindah | | |
| 64 | Laporan diterima 20 Okt, kembali dari tempat magang 15 Okt | Perbaiki tanggal kembali ke 25 Okt (setelah laporan diterima) | Staf Akademik | Ditolak: tanggal kembali pada atau sebelum hari laporannya diterima | | |

## Lulus (syarat lulus: laporan akhir, nilai magang, nilai tugas akhir dan nilai mata kuliah)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 65 | Magang, biaya kuliah lunas, belum ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Laporannya diterima; magangnya berakhir Kembali pada hari itu; In house, menunggu nilai dan Luluskan (unggahan tidak pernah meluluskan) | | |
| 66 | Menunggu laporan (sudah kembali dari tempat magang), biaya kuliah lunas | Unggah laporan akhir | Staf Akademik | Laporannya diterima; magangnya tetap berakhir Kembali seperti dicatat; tetap In house, menunggu nilai dan Luluskan | | |
| 67 | Magang, biaya kuliah lunas, ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Laporannya diterima; belum masuk gelombang: masuk wisuda baru lewat Luluskan, setelah kedua nilai lulus | | |
| 68 | Magang, biaya kuliah belum lunas | Unggah laporan akhir | Staf Akademik | Laporannya diterima dan disimpan; magangnya berakhir Kembali pada hari itu; tetap In house, di daftar Laporan diterima | | |
| 69 | Magang, sudah pindah ke Hotel B | Unggah laporan akhir dengan tanggal kembali sebelum mulai di Hotel B | Staf Akademik | Ditolak sebelum file dikirim ke Drive: tanggal kembali tidak boleh sebelum tempat magangnya sekarang dimulai | | |
| 70 | Menunggu laporan (sudah kembali dari tempat magang) | Unggah laporan akhir dengan tanggal kembali | Staf Akademik | Ditolak sebelum file dikirim ke Drive: kembalinya sudah tercatat; tanggal kembali hanya untuk mahasiswa Magang | | |
| 71 | In house, belum pernah magang | Unggah laporan akhir | Staf Akademik | Ditolak: belum magang; mulai magang dulu dengan tanggal Mulai yang sebenarnya, lalu catat Kembali dari tempat magang | | |
| 72 | Cuti | Unggah laporan akhir | Staf Akademik | Ditolak, dengan alasannya | | |
| 73 | Naik program | Unggah laporan akhir | Staf Akademik | Ditolak: program yang ditinggalkan karena Naik program tidak diluluskan | | |
| 74 | Laporan diterima, belum ada nilai | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti, tanggal diterimanya tetap; tetap di daftar Laporan diterima | | |
| 75 | Lulus, Belum bayar | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Lulus dan Belum bayar, tanggal lulus tidak berubah | | |
| 76 | Lulus, Batal wisuda | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Hanya filenya yang diganti; tetap Batal wisuda (yang mengembalikannya hanya Ikutkan wisuda lagi) | | |
| 77 | Lulus, gelombangnya sudah ditutup (Sudah diwisuda) | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Sudah diwisuda | | |
| 78 | Laporan diterima, biaya kuliah lunas, belum ada nilai; ada gelombang terbuka | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: nilai magangnya belum diisi | | |
| 79 | Laporan diterima, kedua nilai lulus, biaya kuliah lunas; ada gelombang terbuka | Luluskan | Staf Akademik | Menjadi Lulus hari ini; masuk gelombang itu sebagai Belum bayar karena laporannya diterima sebelum Pendaftaran tutup | | |
| 80 | Laporan diterima, nilai ujian laporan magang 0, biaya kuliah lunas | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: nilai ujian laporan magangnya 0; unggah laporan yang sudah diperbaiki, lalu isi nilai ujiannya yang baru | | |
| 81 | Laporan diterima, kedua nilai lulus, biaya kuliah lunas; angkatan sesudah semester pertama di aplikasi, tidak pernah ikut kelas kuliah semester 1 | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: belum mengikuti perkuliahan semester 1. Hanya mahasiswa dari sebelum aplikasi (pindahan dari program lain, atau angkatan sebelum semester pertama yang dimulai di aplikasi) yang dihitung dari kelas kuliah pertamanya; masuk lewat impor Excel tidak mengubah ini | | |
| 82 | Laporan diterima, kedua nilai lulus, biaya kuliah lunas, satu mata kuliah nilai akhirnya 0 | Luluskan | Staf Akademik | Dilewati dan disebut di hasil, dengan mata kuliah yang nilainya belum lengkap atau 0; isi atau perbaiki nilainya dulu (setiap mata kuliah yang pernah diambil, nilai terakhirnya harus di atas 0) | | |
| 83 | Laporan diterima, kedua nilai lulus, biaya kuliah masih belum lunas | Luluskan | Staf Akademik | Dilewati dan disebut di hasil, dengan sisa biaya kuliahnya | | |
| 84 | Menunggu laporan (sudah kembali dari tempat magang) | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: laporan akhirnya belum diterima | | |
| 85 | Magang | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: unggah laporan akhir dulu | | |
| 86 | Lulus | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: sudah Lulus | | |

## Urungkan unggah laporan dan Urungkan lulus

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 87 | Laporan diterima (laporan yang mengakhiri magangnya), belum ada nilai | Urungkan unggah laporan | Staf Akademik | Kembali Magang sejak Mulai magang; magangnya berjalan lagi; laporan ke tempat sampah Drive | | |
| 88 | Lulus lewat Luluskan, Belum bayar | Urungkan lulus | Staf Akademik | Kembali In house, di daftar Laporan diterima; laporan dan nilainya tetap; data wisuda dihapus | | |
| 89 | Lulus dari Magang (laporan yang mengakhiri magangnya), Belum bayar | Urungkan lulus | Staf Akademik | Kembali In house, laporan diterima; laporan dan nilainya tetap; data wisuda dihapus | | |
| 90 | In house | Urungkan lulus (layar yang belum diperbarui) | Staf Akademik | Ditolak: langkah terakhirnya sudah berubah | | |
| 91 | Menunggu laporan (belum ada laporan) | Urungkan unggah laporan (layar yang belum diperbarui) | Staf Akademik | Ditolak: langkah terakhirnya sudah berubah | | |
| 92 | Lulus lewat Luluskan, biaya wisuda sudah dicentang | Urungkan lulus | Staf Akademik | Ditolak: hapus tanda bayar dulu | | |
| 93 | Laporan diterima (laporan yang mengakhiri magangnya), lalu dosen pembimbingnya dinonaktifkan | Urungkan unggah laporan tanpa dosen pembimbing pengganti | Staf Akademik | Ditolak dengan nama dosennya: magangnya tidak dibuka lagi di bawah dosen yang tidak aktif; pilih dosen pembimbing pengganti | | |
| 94 | Laporan diterima (laporan yang mengakhiri magangnya), lalu dosen pembimbingnya dinonaktifkan | Urungkan unggah laporan dengan dosen pembimbing pengganti | Staf Akademik | Kembali Magang sejak Mulai magang; magangnya berjalan lagi di bawah dosen pengganti; laporan ke tempat sampah Drive | | |
| 95 | Lulus lewat Luluskan | Urungkan unggah laporan | Staf Akademik | Ditolak: langkah terakhirnya Luluskan; urungkan lulus dulu, lalu urungkan laporannya | | |
| 96 | Lulus setelah kembali dari tempat magang (In house) | Urungkan lulus | Staf Akademik | Kembali In house; magangnya tetap berakhir Kembali; laporan dan nilainya tetap; data wisuda dihapus | | |
| 97 | Laporan diterima, lalu Cuti dan kembali In house | Urungkan unggah laporan | Staf Akademik | Ditolak: langkah terakhirnya sudah bukan unggah laporan | | |
| 98 | Lulus dari Magang, lalu data D2 mahasiswa itu dibuat dan berstatus In house | Urungkan lulus | Staf Akademik | Ditolak: satu orang hanya studi di satu program | | |
| 99 | Lulus, Terdaftar (biaya wisuda sudah dicentang) | Urungkan lulus | Staf Akademik | Ditolak: hapus tanda bayar dulu | | |
| 100 | Lulus, Tidak ikut | Urungkan lulus | Staf Akademik | Ditolak: pilih Ikutkan gelombang ini dulu | | |
| 101 | Lulus, sudah punya status alumni (Landbase) | Urungkan lulus | Staf Akademik | Ditolak: hapus status alumni dulu | | |
| 102 | Lulus D1, sudah lanjut ke D2 | Urungkan lulus | Staf Akademik | Ditolak: program D2 dimulai berdasarkan kelulusan D1; urungkan lanjut program dulu | | |
| 103 | Lulus, gelombangnya sudah ditutup (Sudah diwisuda) | Urungkan lulus | Staf Akademik | Ditolak: kehadirannya sudah dicatat di gelombang yang ditutup | | |

## Lulus (syarat lulus: laporan akhir, nilai magang, nilai tugas akhir dan nilai mata kuliah)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 104 | Menunggu laporan (sudah kembali dari tempat magang) | Simpan nilai magang 80 | Staf Akademik | Nilai magangnya tersimpan di magang itu | | |
| 105 | Magang | Simpan nilai magang | Staf Akademik | Ditolak: catat Kembali dari tempat magang dulu | | |
| 106 | Menunggu laporan (sudah kembali dari tempat magang) | Simpan nilai ujian laporan magang dengan dosen penguji | Staf Akademik | Ditolak: nilai ujian laporan magang untuk laporan akhirnya; unggah laporan dulu | | |
| 107 | Laporan diterima, belum ada nilai | Simpan nilai ujian laporan magang tanpa dosen penguji | Staf Akademik | Ditolak: pilih dosen penguji dulu | | |
| 108 | Laporan diterima, belum ada nilai | Simpan nilai magang, dosen penguji dan nilai ujian laporan magang | Staf Akademik | Ketiganya tersimpan; tetap In house sampai Luluskan | | |
| 109 | Lulus | Ubah nilai ujian laporan magang | Staf Akademik | Ditolak: nilai orang yang sudah Lulus tidak diubah; urungkan lulus dulu bila nilainya salah | | |

## Urungkan unggah laporan dan Urungkan lulus

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 110 | Laporan diterima, kedua nilai lulus | Urungkan unggah laporan | Staf Akademik | Ditolak: kosongkan nilainya dulu, supaya tidak ada nilai yang hilang tanpa disadari | | |

## Lulus (syarat lulus: laporan akhir, nilai magang, nilai tugas akhir dan nilai mata kuliah)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 111 | Laporan diterima, nilai ujian laporan magang 0 | Unggah laporan akhir lagi (laporan yang sudah diperbaiki) | Staf Akademik | Laporan diganti, tanggal diterimanya tetap; nilai ujian laporan magang yang lama tetap sampai dosen penguji memberi nilai baru | | |

## Magang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 112 | Kembali dari tempat magang, nilai magang 0 | Mulai magang di tempat lain | Staf Akademik | Mengulang magang: magang baru di Hotel B, menjadi Magang sejak Mulai; magang lama tetap dengan nilainya | | |

## Lulus (syarat lulus: laporan akhir, nilai magang, nilai tugas akhir dan nilai mata kuliah)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 113 | Menunggu laporan (sudah kembali dari tempat magang) | Isi nilai magang 80 di portal dosen | Dosen pembimbingnya | Nilai magangnya tersimpan dan langsung dipakai untuk Luluskan | | |
| 114 | Menunggu laporan (sudah kembali dari tempat magang) | Isi nilai magang di portal dosen | Dosen lain | Ditolak: mahasiswa ini bukan bimbingan atau ujiannya (tidak ditemukan) | | |
| 115 | Laporan diterima, nilai ujian laporan magang 0 | Ubah nilai ujian laporan magang ke 70 di portal dosen | Dosen pengujinya | Nilai ujian laporan magangnya tersimpan | | |
| 116 | Laporan diterima, belum ada dosen penguji | Isi nilai ujian laporan magang di portal dosen | Dosen pembimbingnya | Ditolak: nilai ujian laporan magang hanya dari dosen pengujinya (tidak ditemukan) | | |
| 117 | Lulus | Ubah nilai magang di portal dosen | Dosen pembimbingnya | Ditolak: nilai orang yang sudah Lulus tidak diubah | | |

## Magang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 118 | Kembali dari tempat magang, nilai magang 0 | Urungkan kembali | Staf Akademik | Dilewati dan disebut di hasil: kosongkan nilai magangnya dulu | | |

## Status wisuda

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 119 | Belum bayar | Tandai sudah bayar | Staf Akademik | Terdaftar: biaya wisuda dicentang dan biaya kuliah lunas | | |
| 120 | Belum bayar, lalu kasir mencatat biaya kuliahnya belum lunas | Tandai sudah bayar | Staf Akademik | Uangnya dicatat; menjadi Biaya kuliah belum lunas, belum terdaftar | | |
| 121 | Tidak ikut, biaya wisuda belum dicentang | Tandai sudah bayar | Staf Akademik | Uangnya dicatat; tetap Tidak ikut | | |
| 122 | Menunggu gelombang wisuda berikutnya (tidak ikut gelombang yang sudah ditutup) | Tandai sudah bayar | Staf Akademik | Dilewati: tanda bayar dicatat setelah masuk gelombang yang dibuka | | |
| 123 | Terdaftar | Tandai sudah bayar | Staf Akademik | Dilewati: biaya wisudanya sudah ditandai dibayar, tidak ada yang diubah | | |
| 124 | Belum bayar; layar lama mengirim data wisuda yang sudah tidak ada | Tandai sudah bayar | Staf Akademik | Dilewati: data wisudanya tidak ditemukan; muat ulang halaman | | |
| 125 | Batal wisuda | Tandai sudah bayar | Staf Akademik | Dilewati: pilih Ikutkan wisuda lagi dulu | | |
| 126 | Terdaftar | Hapus tanda bayar | Staf Akademik | Kembali Belum bayar | | |
| 127 | Batal wisuda, biaya wisuda sudah dicentang | Hapus tanda bayar | Staf Akademik | Tanda bayar dihapus; tetap Batal wisuda | | |
| 128 | Menunggu gelombang wisuda berikutnya, biaya wisuda sudah dicentang | Hapus tanda bayar | Staf Akademik | Tanda bayar dihapus; tetap Menunggu gelombang wisuda berikutnya (tanda bayar orang yang menunggu hanya bisa dihapus) | | |
| 129 | Belum bayar | Hapus tanda bayar | Staf Akademik | Dilewati: biaya wisudanya belum ditandai dibayar, tidak ada yang diubah | | |
| 130 | Sudah diwisuda | Hapus tanda bayar | Staf Akademik | Dilewati: sudah diwisuda; kehadiran salah diperbaiki lewat Koreksi kehadiran | | |
| 131 | Belum bayar | Tidak ikut, dengan alasan | Staf Akademik | Menjadi Tidak ikut | | |
| 132 | Terdaftar | Tidak ikut, dengan alasan (mundur setelah terdaftar) | Staf Akademik | Menjadi Tidak ikut; biaya wisuda tetap tercentang | | |
| 133 | Tidak ikut | Tidak ikut lagi, dengan alasan lain | Staf Akademik | Dilewati: untuk mengganti alasannya, pilih Ikutkan gelombang ini dulu | | |
| 134 | Menunggu gelombang wisuda berikutnya (tidak ikut gelombang yang sudah ditutup) | Tidak ikut, dengan alasan | Staf Akademik | Dilewati: Tidak ikut dicatat setelah masuk gelombang yang dibuka | | |
| 135 | Menunggu gelombang wisuda berikutnya (tidak ikut gelombang yang sudah ditutup) | Ikutkan gelombang ini | Staf Akademik | Dilewati: ia ikut otomatis saat gelombang baru dibuka | | |
| 136 | Tidak ikut | Ikutkan gelombang ini | Staf Akademik | Kembali Belum bayar di gelombang itu; alasannya tetap ada di catatan audit | | |
| 137 | Belum bayar | Ikutkan gelombang ini | Staf Akademik | Dilewati: sudah ikut gelombang ini | | |
| 138 | Belum bayar | Batal wisuda, dengan alasan | Staf Akademik | Menjadi Batal wisuda: keluar dari gelombang dan tidak ikut gelombang mana pun | | |
| 139 | Batal wisuda | Batal wisuda lagi | Staf Akademik | Dilewati: sudah Batal wisuda, tidak ada yang diubah | | |
| 140 | Sudah diwisuda | Batal wisuda | Staf Akademik | Dilewati: sudah diwisuda | | |
| 141 | Batal wisuda, laporannya diterima sebelum Pendaftaran tutup gelombang yang terbuka | Ikutkan wisuda lagi | Staf Akademik | Masuk gelombang itu seperti Lulus yang baru: Belum bayar | | |
| 142 | Belum bayar | Ikutkan wisuda lagi | Staf Akademik | Dilewati: tidak sedang Batal wisuda | | |
| 143 | Tidak ikut | Urungkan tidak ikut | Staf Akademik | Kembali Belum bayar; alasannya hilang dari data wisuda, tetap ada di catatan audit | | |
| 144 | Tidak ikut | Urungkan dengan langkah yang bukan tindakan wisuda | Staf Akademik | Ditolak seluruhnya: langkah itu tidak ditemukan; tidak ada yang diubah | | |
| 145 | Terdaftar | Urungkan tandai sudah bayar | Staf Akademik | Tanda bayar yang sama dihapus: kembali Belum bayar | | |
| 146 | Batal wisuda sewaktu menunggu (belum ada gelombang terbuka), lalu gelombang baru dibuka | Urungkan batal wisuda | Staf Akademik | Masuk gelombang yang baru dibuka seperti Lulus yang baru (laporannya diterima sebelum Pendaftaran tutupnya): Belum bayar | | |
| 147 | Tidak ikut, lalu gelombangnya ditutup (menunggu gelombang wisuda berikutnya) | Urungkan tidak ikut | Staf Akademik | Dilewati: datanya sudah berubah sejak itu | | |
| 148 | Sudah diwisuda (biaya wisuda dicentang di gelombang itu) | Urungkan tandai sudah bayar | Staf Akademik | Dilewati: sudah diwisuda; kehadiran salah diperbaiki lewat Koreksi kehadiran | | |

## Buka dan tutup gelombang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 149 | Menunggu gelombang wisuda berikutnya (tidak ikut gelombang yang sudah ditutup) | Buka gelombang wisuda baru, Pendaftaran tutup belum lewat | Staf Akademik | Masuk gelombang baru: Belum bayar | | |
| 150 | Menunggu gelombang wisuda berikutnya; laporannya diterima hari ini | Buka gelombang wisuda baru dengan Pendaftaran tutup yang sudah lewat | Staf Akademik | Gelombang dibuka; mahasiswa ini tetap menunggu karena laporannya masuk setelah Pendaftaran tutup | | |
| 151 | Belum bayar di gelombang yang terbuka | Buka gelombang wisuda baru | Staf Akademik | Ditolak: tutup dulu gelombang yang terbuka | | |
| 152 | Menunggu: laporannya masuk setelah Pendaftaran tutup gelombang yang terbuka | Ubah gelombang: Pendaftaran tutup dimundurkan melewati hari laporannya | Staf Akademik | Masuk gelombang itu: Belum bayar | | |
| 153 | Belum bayar di gelombang yang terbuka | Ubah gelombang: tanggal upacara sebelum Pendaftaran tutup | Staf Akademik | Ditolak: upacara pada atau setelah Pendaftaran tutup | | |
| 154 | Belum bayar di gelombang yang upacaranya sudah lewat | Ubah gelombang: tanggal upacara dipindah ke hari yang akan datang | Staf Akademik | Ditolak: upacara yang sudah berlangsung tidak dipindah ke depan; gelombangnya ditutup dengan Catat kehadiran dan tutup | | |
| 155 | Gelombang dengan mahasiswa Terdaftar, upacara belum berlangsung | Catat kehadiran dan tutup | Staf Akademik | Ditolak: gelombang ditutup setelah upacara | | |
| 156 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Terdaftar | Catat kehadiran dan tutup, mahasiswa ini dicentang hadir | Staf Akademik | Sudah diwisuda di gelombang itu; status alumni menjadi Alumni | | |
| 157 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Terdaftar | Catat kehadiran dan tutup, mahasiswa ini tidak dicentang | Staf Akademik | Tidak hadir: menunggu gelombang wisuda berikutnya dengan tanda bayarnya; status alumni menjadi Alumni | | |
| 158 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Belum bayar | Catat kehadiran dan tutup | Staf Akademik | Tidak ikut dengan alasan "belum bayar biaya wisuda": menunggu gelombang wisuda berikutnya; status alumni menjadi Alumni | | |
| 159 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Belum bayar | Catat kehadiran dan tutup, mahasiswa ini dicentang hadir | Staf Akademik | Ditolak: hanya mahasiswa Terdaftar yang bisa ditandai hadir | | |
| 160 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Biaya kuliah belum lunas | Catat kehadiran dan tutup | Staf Akademik | Tidak ikut dengan alasan "biaya kuliah belum lunas": menunggu gelombang wisuda berikutnya dengan tanda bayarnya; gelombangnya tetap ditutup | | |
| 161 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Tidak ikut | Catat kehadiran dan tutup | Staf Akademik | Menunggu gelombang wisuda berikutnya, alasannya tercatat di gelombang itu; status alumni menjadi Alumni | | |
| 162 | Terdaftar, upacara belum berlangsung | Hapus gelombang | Staf Akademik | Gelombang dihapus; mahasiswa ini kembali menunggu dengan tanda bayarnya | | |
| 163 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Terdaftar | Hapus gelombang | Staf Akademik | Ditolak: setelah upacara gelombang ditutup dengan kehadirannya | | |
| 164 | Sudah diwisuda (gelombangnya sudah ditutup) | Hapus gelombang | Staf Akademik | Ditolak: gelombang yang ditutup tidak dihapus | | |

## Koreksi kehadiran

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 165 | Sudah diwisuda; belum ada gelombang terbuka | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Tidak hadir: menunggu gelombang wisuda berikutnya dengan tanda bayarnya; status alumni tetap | | |
| 166 | Sudah diwisuda; gelombang wisuda berikutnya sudah dibuka | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Masuk gelombang yang terbuka seperti Ikutkan wisuda lagi: Terdaftar karena tanda bayarnya terbawa | | |
| 167 | Tidak hadir di gelombang yang ditutup | Koreksi kehadiran menjadi Hadir | Staf Akademik | Sudah diwisuda di gelombang itu | | |
| 168 | Tidak ikut karena biaya kuliah belum lunas, lalu kasir mencatat lunas | Koreksi kehadiran menjadi Hadir | Staf Akademik | Sudah diwisuda di gelombang itu (kasir dibaca ulang) | | |
| 169 | Tidak ikut karena biaya kuliah belum lunas | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Ditolak: Tidak ikut karena biaya kuliah belum lunas hanya dikoreksi menjadi Hadir, setelah kasir mencatat lunas | | |
| 170 | Tidak ikut karena biaya kuliah belum lunas; kasir masih mencatat belum lunas | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: biaya kuliah belum lunas, dengan sisanya | | |
| 171 | Tidak ikut dengan alasan yang diketik staf, sama kata demi kata dengan "biaya kuliah belum lunas" | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: hanya Tidak ikut yang dicatat otomatis saat gelombang ditutup karena biaya kuliah belum lunas yang bisa dikoreksi | | |
| 172 | Tidak ikut (alasan lain) di gelombang yang ditutup | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: hanya Tidak ikut karena biaya kuliah belum lunas yang bisa menjadi Hadir | | |
| 173 | Tidak hadir di gelombang yang ditutup, lalu gelombang sesudahnya juga ditutup | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: gelombang sesudahnya sudah ditutup | | |
| 174 | Tidak hadir, lalu tanda bayarnya dihapus | Koreksi kehadiran menjadi Hadir | Staf Akademik | ⚠ Ditolak: Hadir perlu biaya wisuda yang ditandai dibayar | | |
| 175 | Tidak hadir, lalu Batal wisuda | Koreksi kehadiran menjadi Hadir | Staf Akademik | ⚠ Ditolak: pilih Ikutkan wisuda lagi dulu | | |
| 176 | Sudah diwisuda (gelombangnya sudah ditutup) | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: kehadirannya sudah tercatat Hadir, tidak ada yang diubah | | |
| 177 | Tidak ikut (alasan lain) di gelombang yang ditutup | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Ditolak: Tidak ikut tidak dikoreksi menjadi Tidak hadir | | |
| 178 | Terdaftar di gelombang yang upacaranya sudah lewat, belum ditutup | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Ditolak: kehadirannya dicatat lewat Catat kehadiran dan tutup | | |
| 179 | Sudah diwisuda; layar lama mengirim data wisuda yang tidak ada di gelombang itu | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Ditolak: mahasiswa itu tidak tercatat di gelombang ini; muat ulang halaman | | |

## Status alumni

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 180 | Lulus, Belum bayar | Ubah status alumni ke Landbase dengan tempat kerja | Staf Akademik | Menjadi Landbase (boleh sebelum wisuda) | | |
| 181 | Lulus, Belum bayar | Ubah status alumni ke Landbase dengan tempat kerja, Sejak besok | Staf Akademik | Ditolak: Sejak tidak boleh melewati hari ini; status alumni dicatat pada harinya | | |
| 182 | In house | Ubah status alumni ke Landbase | Staf Akademik | Dilewati: status alumni hanya untuk mahasiswa Lulus | | |
| 183 | Sudah diwisuda di gelombang yang ditutup | Hapus status alumni | Staf Akademik | Ditolak: mahasiswa gelombang yang ditutup tetap punya status alumni | | |
| 184 | Tidak hadir di gelombang yang ditutup | Hapus status alumni | Staf Akademik | Ditolak: mahasiswa gelombang yang ditutup tetap punya status alumni, hadir atau tidak | | |
| 185 | Batal wisuda, lalu gelombangnya ditutup (menjadi Alumni) | Hapus status alumni | Staf Akademik | ⚠ Status alumni dihapus: ia tidak tercatat di gelombang yang ditutup | | |

## Program

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 186 | In house D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 In house dengan NIM yang sama; data D1 menjadi Naik program dan keluar dari kelasnya | | |
| 187 | Cuti D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 In house; data D1 menjadi Naik program, alasan cuti dihapus | | |
| 188 | Lulus D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 dengan NIM yang sama; data D1 tetap Lulus | | |
| 189 | Magang | Lanjut program | Staf Akademik | Ditolak: catat Kembali dari tempat magang dulu | | |
| 190 | Keluar | Lanjut program | Staf Akademik | Ditolak | | |
| 191 | In house D1 | Lanjut program ke D1 | Staf Akademik | Ditolak: program baru harus lebih tinggi | | |
| 192 | In house D1 FBS | Lanjut program ke D2 HK | Staf Akademik | Ditolak: program baru harus di jurusan yang sama | | |
| 193 | In house D1 | Lanjut program ke D3 | Staf Akademik | Boleh melompati satu program; data D1 menjadi Naik program | | |
| 194 | Naik program (D1, sudah lanjut ke D2) | Lanjut program dari data D1 | Staf Akademik | Ditolak | | |
| 195 | Lulus D1, sudah lanjut ke D2 | Lanjut program dari data D1 | Staf Akademik | Ditolak: lanjut program hanya dari data program terbaru | | |
| 196 | In house D1 di kelas A, sudah punya kelas kuliah semester ini | Lanjut program ke D2 | Staf Akademik | Data D1 menjadi Naik program, keluar dari kelas A dan dari kelas kuliahnya mulai semester ini | | |
| 197 | Naik program D1, sudah lanjut ke D2 | Urungkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus; data D1 kembali In house | | |
| 198 | Lulus D1, sudah lanjut ke D2 | Urungkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus; data D1 tetap Lulus | | |
| 199 | In house, data pertama (bukan hasil Lanjut program) | Urungkan lanjut program | Staf Akademik | Ditolak: tidak ada lanjut program yang bisa diurungkan | | |
| 200 | Naik program D1, data D2 sudah ikut kelas kuliah, belum ada nilai atau absensi | Urungkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus bersama kelas kuliah yang diikutinya; data D1 kembali In house | | |
| 201 | Naik program D1, data D2 sudah punya nilai di kelas kuliah | Urungkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru sudah dipakai | | |
| 202 | Naik program D1, data D2 sudah mulai magang | Urungkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru sudah dipakai | | |
| 203 | Naik program D1, data D2 sudah Cuti | Urungkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru bukan In house lagi | | |
| 204 | Naik program | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program data Naik program tidak diubah | | |
| 205 | Lulus | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program yang sudah diselesaikan tidak diubah; gunakan Lanjut program | | |
| 206 | In house | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Program berubah | | |
| 207 | In house di kelas A, sudah punya kelas kuliah semester ini | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program hanya bisa dikoreksi sebelum ada kelas kuliah | | |

## Kelas dan mata kuliah

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 208 | In house di kelas A, sudah punya kelas kuliah semester ini | Pindah ke kelas B | Staf Akademik | Pindah ke kelas B; keluar dari kelas kuliah kelas A dan masuk ke kelas kuliah kelas B | | |
| 209 | Naik program D1, dulu di kelas A | Pindah ke kelas B | Staf Akademik | Ditolak: data Naik program tidak masuk kelas lagi | | |
| 210 | In house di kelas A, sudah punya kelas kuliah, tidak ada semester aktif | Pindah ke kelas B | Staf Akademik | Ditolak: mulai semester dulu, agar kelas kuliahnya ikut pindah dengan benar | | |
| 211 | In house di kelas A, kelas kuliahnya belum dibuat | Buat kelas kuliah untuk kelas A | Staf Akademik | Mata kuliah dibuat dan mahasiswa In house kelas A masuk ke dalamnya | | |
| 212 | In house di kelas A, kelas kuliahnya belum dibuat, kedua mata kuliahnya sudah lulus di semester sebelumnya | Buat kelas kuliah untuk kelas A | Staf Akademik | Tidak dimasukkan ke mata kuliah yang sudah lulus; mengulang ditambahkan sendiri lewat Tambah mahasiswa | | |
| 213 | In house di kelas A, kelas kuliahnya belum dibuat, tidak ada semester aktif | Buat kelas kuliah untuk kelas A | Staf Akademik | Ditolak: mulai semester dulu | | |

## Magang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 214 | Magang di kelas A; kelas kuliah kelas A semester ini dibuat saat ia di tempat magang | Kembali dari tempat magang | Staf Akademik | Menjadi In house dan langsung masuk ke kelas kuliah kelas A semester ini | | |

## Lulus (syarat lulus: laporan akhir, nilai magang, nilai tugas akhir dan nilai mata kuliah)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 215 | Magang di kelas A, biaya kuliah lunas | Unggah laporan akhir | Staf Akademik | Laporannya diterima dan kembali In house; tetap di kelas A sampai Luluskan | | |

## Status perkuliahan

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 216 | In house di kelas A, sudah punya kelas kuliah semester ini | Ubah status ke Cuti | Staf Akademik | Cuti; tetap tercatat di kelas kuliah kelas A semester ini dengan tanda, tapi tidak dihitung dan tidak di KRS | | |
| 217 | Cuti di kelas A, kelas kuliah kelas A semester ini sudah ada | Ubah status ke In house | Staf Akademik | In house dan langsung masuk lagi ke kelas kuliah kelas A semester ini | | |

## Kelas dan mata kuliah

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 218 | Cuti di kelas A, kelas kuliah kelas A semester ini sudah ada | Pindah ke kelas B | Staf Akademik | Pindah ke kelas B dan keluar dari kelas kuliah kelas A; masuk ke kelas kuliah kelas B begitu kembali In house | | |

## Tugas akhir (D3)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 219 | D3 In house, laporan diterima, nilai magang dan nilai ujian laporan magang lulus | Unggah tugas akhir | Staf Akademik | Tugas akhirnya diterima dan tanggal diterimanya tercatat; belum Lulus | | |
| 220 | D3 In house, laporan diterima, nilai magang belum diisi | Unggah tugas akhir | Staf Akademik | Ditolak: magangnya belum lulus (laporan, nilai magang dan nilai ujian laporan magang) | | |
| 221 | D1 In house, laporan diterima | Unggah tugas akhir | Staf Akademik | Ditolak: program D1 tidak punya tugas akhir | | |
| 222 | D3, tugas akhir diterima, belum ada nilainya | Urungkan unggah tugas akhir | Staf Akademik | Dokumennya dibatalkan; tugas akhirnya belum ada lagi | | |
| 223 | D3, tugas akhir diterima dan sudah dinilai | Urungkan unggah tugas akhir | Staf Akademik | Ditolak: kosongkan nilai tugas akhirnya dulu | | |
| 224 | D3, tugas akhir diterima, belum ada nilainya | Simpan dosen penguji tugas akhir dan nilai tugas akhir 70 | Staf Akademik | Dosen pengujinya dan nilai tugas akhirnya tersimpan | | |
| 225 | D3, tugas akhir diterima, belum ada dosen pengujinya | Simpan nilai tugas akhir 70 | Staf Akademik | Ditolak: pilih dosen penguji tugas akhir dulu | | |
| 226 | D3, tugas akhir belum diunggah | Simpan nilai tugas akhir 70 | Staf Akademik | Ditolak: unggah tugas akhir dulu | | |

## Lulus (syarat lulus: laporan akhir, nilai magang, nilai tugas akhir dan nilai mata kuliah)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 227 | D3, magang selesai, tugas akhir belum diunggah, biaya kuliah lunas | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: tugas akhirnya belum diterima | | |
| 228 | D3, tugas akhir diterima, belum ada nilainya | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: nilai tugas akhirnya belum diisi | | |

## Siapa boleh melakukan apa

Pengguna dengan peran lain mendapat penolakan. Pimpinan dan calon mahasiswa belum punya tugas di rilis 1, dan mahasiswa belum masuk aplikasi.

**Siapa saja:** Masuk

**Semua pengguna yang sudah masuk:** Keluar dari aplikasi · Ganti kata sandi sendiri

**Admin Sistem:** Tambah pengguna · Ubah atau nonaktifkan pengguna · Atur peran pengguna · Reset kata sandi · Tambah pegawai · Ubah pegawai · Impor pegawai

**Admin Sistem, Staf Akademik:** Atur mata kuliah dosen · Aktifkan atau nonaktifkan dosen

**Staf Akademik:** Tambah jurusan · Ubah jurusan · Hapus jurusan · Tambah ruang · Ubah nama ruang · Hapus ruang · Tambah mata kuliah · Ubah mata kuliah · Hapus mata kuliah · Impor mata kuliah · Atur kurikulum · Impor kurikulum · Tambah kelas · Ubah kelas · Hapus kelas · Impor kelas · Tambah semester · Mulai semester · Tutup semester · Ubah tanggal semester · Hapus semester · Buat kelas kuliah · Batalkan kelas kuliah ini · Pulihkan kelas kuliah · Atur dosen kelas kuliah · Isi dosen otomatis · Atur jadwal kelas kuliah · Ubah pertemuan · Batalkan pertemuan · Batal dibatalkan (pertemuan) · Kembalikan pertemuan ke jadwal · Hapus pertemuan yang perlu dicek · Tambah mahasiswa ke kelas kuliah · Keluarkan mahasiswa dari kelas kuliah · Tambah mitra · Ubah mitra · Unggah MoU mitra · Tambah mahasiswa · Ubah data atau status mahasiswa · Perbaiki tanggal di riwayat status · Impor mahasiswa · Pratinjau ubah status massal · Ubah status perkuliahan massal · Ubah status alumni · Lanjut program · Urungkan lanjut program · Mulai magang · Kembali dari tempat magang · Pindah tempat · Ganti dosen pembimbing · Urungkan langkah magang terakhir · Perbaiki tempat magang · Perbaiki magang yang sudah berakhir (tanggal berakhir, dosen pembimbing) · Unggah laporan akhir (menunggu nilai dan Luluskan) · Simpan nilai magang, dosen penguji laporan magang dan nilai ujian laporan magang · Impor nilai magang, nilai ujian laporan magang dan (D3) nilai tugas akhir dari Excel · Luluskan (laporan, nilai lulus, kurikulum selesai, biaya kuliah lunas) · Urungkan unggah laporan · Unggah tugas akhir (D3) · Urungkan unggah tugas akhir · Simpan dosen penguji tugas akhir dan nilai tugas akhir · Urungkan lulus · Tindakan wisuda (Tandai sudah bayar, Hapus tanda bayar, Tidak ikut, Ikutkan gelombang ini, Batal wisuda, Ikutkan wisuda lagi) · Urungkan tindakan wisuda · Buka gelombang wisuda · Ubah gelombang wisuda · Hapus gelombang wisuda (sebelum upacara) · Catat kehadiran dan tutup gelombang wisuda · Koreksi kehadiran

**Staf Akademik, Dosen:** Isi absensi pertemuan · Isi nilai kelas kuliah · Impor nilai kelas kuliah dari Excel

**Dosen:** Dosen memindahkan tempat magang mahasiswa bimbingannya · Dosen mengisi nilainya sendiri (pembimbing: nilai magang, penguji laporan magang: nilai ujian laporan magang, penguji tugas akhir: nilai tugas akhir)

---

Dasar keputusan tiap baris tercatat di `academic-api/test/transition-table.ts` dan `test/permission-table.ts`. Setelah ada perubahan, buat ulang dokumen ini dengan `node test/render-rule-tables.ts`.
