"""Pure release metadata/document rules; package checks use real native artifacts in CI."""
import os
import unittest
from desktop_release import TARGETS, asset_name, metadata, next_minor, release_notes, release_tag, render, transient_bundle_failure


class ReleaseTests(unittest.TestCase):
    def test_only_macos_disk_eject_races_are_retryable(self):
        detail = 'hdiutil: could not eject disk2 - Resource busy'
        self.assertTrue(transient_bundle_failure('aarch64-apple-darwin',detail))
        self.assertFalse(transient_bundle_failure('x86_64-pc-windows-msvc',detail))
        self.assertFalse(transient_bundle_failure('aarch64-apple-darwin','invalid code signature'))

    def test_versions_and_icons(self):
        _, _, version = metadata()
        self.assertTrue(version)

    def test_weekly_bump_is_the_next_minor(self):
        self.assertEqual(next_minor('0.1.0'),'0.2.0')
        self.assertEqual(next_minor('1.9.3'),'1.10.0')

    def test_complete_matching_builds_are_required(self):
        os.environ.setdefault('GITHUB_REPOSITORY','hyperdimensionalcomputingai/example')
        records=[{'target':t,'platform':label,'commit':'a'*40,'version':'0.1.0','mode':'dry_run','runId':'1'} for t,(label,*_) in TARGETS.items()]
        text=render(records,{})
        self.assertIn('without verified publisher signing',text)
        self.assertIn('do not verify the publisher',text)
        with self.assertRaises(AssertionError): render(records[:-1],{})
        records[-1]['commit']='b'*40
        with self.assertRaises(AssertionError): render(records,{})

    def test_installer_names_are_readable_and_versioned(self):
        self.assertEqual(asset_name('DataProbe','0.1.0','aarch64-apple-darwin','.dmg'),'DataProbe-0.1.0-macos-arm64.dmg')
        self.assertEqual(asset_name('DataProbe','0.1.0','x86_64-pc-windows-msvc','.exe'),'DataProbe-0.1.0-windows-x64-setup.exe')
        self.assertEqual(asset_name('DataProbe','0.1.0','x86_64-unknown-linux-gnu','.AppImage'),'DataProbe-0.1.0-linux-x64.AppImage')
        self.assertEqual(asset_name('DataProbe','0.1.0','x86_64-unknown-linux-gnu','.deb'),'DataProbe-0.1.0-linux-x64.deb')

    def test_release_tags_match_the_app_version(self):
        self.assertEqual(release_tag('refs/tags/v0.1.0','0.1.0'),('v0.1.0',False))
        self.assertEqual(release_tag('refs/tags/v0.1.0-rc.1','0.1.0'),('v0.1.0-rc.1',True))
        for ref in ['refs/tags/v0.1.1','refs/tags/v0.1.0-beta','refs/heads/main','']:
            with self.assertRaises(AssertionError): release_tag(ref,'0.1.0')

    def test_release_notes_are_public(self):
        records=[{'target':t,'platform':label,'commit':'a'*40,'version':'0.1.0',
                  'files':[{'name':asset_name('DataProbe','0.1.0',t,'.dmg')}]} for t,(label,*_) in TARGETS.items()]
        notes=release_notes('0.1.0',['- feat: a change (#1)'],records)
        self.assertIn('DataProbe-0.1.0-macos-arm64.dmg',notes)
        self.assertIn("## What's changed\n\n- feat: a change (#1)",notes)
        self.assertNotIn('internal',notes.lower())
        self.assertIn('https://dataprobe.hdclabs.ai/install-dataprobe/',notes)

    def test_notes_published_before_the_build_say_installers_are_coming(self):
        notes=release_notes('0.2.0',['- fix: a change (#2)'])
        self.assertIn('- fix: a change (#2)',notes)
        self.assertIn('installers are building',notes)
        self.assertNotIn('SHA256SUMS',notes)
        self.assertNotIn("What's changed",release_notes('0.1.0',[]))


if __name__=='__main__': unittest.main()
